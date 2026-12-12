import { afterEach, expect, test } from "bun:test"
import { TcpReplyCell, TcpReplyDone } from "../browser/net/net-constants.js"
import { createRing, RingReader } from "../browser/net/ring.js"
import {
  IMAGE_INACTIVE,
  PARK_LANE_BYTES,
  ParkLaneWord,
  PermitState,
  parkLaneUserTicks,
} from "../core/control/park-lane.js"
import { controlStore } from "../core/control/cells.js"
import { directoryState } from "../proc/directory/state.js"
import { OwnerThreads } from "../proc/owner/threads.js"
import { ProcessErrno } from "../proc/types.js"
import { RunState } from "../proc/directory/admission.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsGuestClient, VfsKernelDispatcher, LaneSupervisor } from "../vfs/transport/index.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { procRows } from "./fixtures/proc-rows.js"
import { readAllBytes } from "./support/driver-conformance.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function machine(afterSample?: (parked: boolean) => void) {
  const time = new Int32Array(new SharedArrayBuffer(8))
  const clock = { sinceBoot: () => Atomics.load(time, 0), bootEpochMs: 0 }
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const table = new FsContextTable(engine, { clock })
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable: table })
  cleanup.push(() => dispatcher.close())
  const source = new ProcfsSource(table, undefined, undefined, clock, {
    counts: () => dispatcher.activity.counts(),
    secondary: (context, tid) => dispatcher.activity.secondary(context, tid),
    writer: (context, signal) => dispatcher.activity.writer(context, signal),
    taskParked(context, secondary, reader) {
      const parked = dispatcher.activity.taskParked(context, secondary, reader)
      afterSample?.(parked)
      return parked
    },
  })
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
  const attach = (park?: SharedArrayBuffer, contextKey = 1, creatorKey?: number) => {
    const { view, ownerEpoch } = supervisor.admitLane()
    const { port1, port2 } = new MessageChannel()
    cleanup.push(
      () => port2.close(),
      () => port1.close(),
    )
    const caller = { ...ROOT_CALLER, contextKey }
    const creator = creatorKey === undefined ? undefined : { laneId: creatorKey, generation: 1 }
    dispatcher.attachLane(view, port1, { caller, park, creator })
    const guest = new VfsGuestClient({
      laneId: view.laneId,
      sab: view.sab,
      doorbellPort: port2,
      ownerEpoch,
      caller,
    })
    cleanup.push(() => guest.close())
    return guest
  }
  let nextTask = 100
  const threads = new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => false })
  const image = (context = 1, creatorKey?: number) => {
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const guest = attach(parkLane, context, creatorKey)
    const key = guest.view.laneId
    const words = new Int32Array(parkLane)
    const publish = (value: number) => Atomics.store(words, ParkLaneWord.ACTIVITY, value)
    return {
      key,
      guest,
      parkLane,
      park: () => publish(-key),
      wake: () => publish(key),
      finish: () => publish(IMAGE_INACTIVE),
    }
  }
  const mains = new Map<number, number>()
  const main = (handle = rows.root, context = 1) => {
    const lane = image(context)
    threads.registerMain({ ...lane, handle, generation: 1 })
    mains.set(context, lane.key)
    return lane
  }
  const spawn = (handle = rows.root, context = 1, creator = mains.get(context)) => {
    const lane = image(context, creator)
    const thread = threads.bindThread(threads.reserveThread(handle, 1), lane)
    const words = new Int32Array(lane.parkLane)
    expect(Atomics.load(words, ParkLaneWord.PERMIT)).toBe(PermitState.PENDING)
    expect(Atomics.load(words, ParkLaneWord.SECONDARY_TASK)).toBe(thread.task!.id)
    threads.grantPermit(lane.key)
    threads.enter(thread)
    return lane
  }
  const check = async (path: string, state: string, wchan: number) => {
    const stat = await text(`${path}/stat`)
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    expect(fields[0]).toBe(state[0]!)
    expect(fields[35 - 3]).toBe(String(wchan))
    expect(await text(`${path}/status`)).toContain(`State:\t${state}\n`)
  }
  return {
    time,
    table,
    rows,
    source,
    text,
    attach,
    dispatcher,
    main,
    spawn,
    check,
    image,
    threads,
    engine,
  }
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
  const { key: laneId, parkLane: lane } = m.main()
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
  await m.check("1", "S (sleeping)", 1)
  Atomics.store(reply, TcpReplyCell.Done, TcpReplyDone.Ready)
  Atomics.notify(reply, TcpReplyCell.Done)
  await activity(lane, laneId)
  Atomics.store(m.time, 0, 10000)
  expect(await m.text("loadavg")).toBe("0.08 0.02 0.01 1/1 1\n")
  expect(await m.text("stat")).toContain("\nprocs_running 1\n")
  await m.check("1", "R (running)", 0)
  release()
  await activity(lane, -laneId)
  Atomics.store(m.time, 0, 15000)
  expect(await m.text("loadavg")).toBe("0.07 0.02 0.00 0/1 1\n")
  await m.check("1/task/1", "S (sleeping)", 1)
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
  const a = m.attach(first).view.laneId
  const b = m.attach(second).view.laneId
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
  expect(m.dispatcher.activity.counts().size).toBe(0)
})

test("process state follows the leader, each task follows its own wait, and stop and exit win", async () => {
  const m = await machine()
  const leader = m.main()
  const first = m.spawn()
  const second = m.spawn()
  leader.park()
  first.wake()
  second.park()
  await m.check("1", "S (sleeping)", 0)
  await m.check("1/task/1", "S (sleeping)", 1)
  await m.check("1/task/100", "R (running)", 0)
  await m.check("1/task/101", "S (sleeping)", 1)
  leader.wake()
  first.park()
  await m.check("1", "R (running)", 0)
  await m.check("1/task/100", "S (sleeping)", 1)
  await m.check("100", "S (sleeping)", 0)
  m.rows.setRunState(m.rows.root, RunState.SLEEPING)
  await m.check("1/task/1", "S (sleeping)", 1)
  m.rows.setRunState(m.rows.root, RunState.STOPPED)
  await m.check("1", "T (stopped)", 0)
  await m.check("1/task/100", "T (stopped)", 1)
  m.rows.setRunState(m.rows.root, RunState.RUNNING)
  await m.check("1/task/100", "S (sleeping)", 1)
  m.threads.retire(first.key)
  await expect(m.text("1/task/100/status")).rejects.toMatchObject({ errno: Errno.ENOENT })
  m.threads.imageStopped(second.key)
  await m.check("1", "R (running)", 0)
  leader.park()
  m.rows.setRunState(m.rows.root, RunState.STOPPED)
  m.rows.exit(m.rows.root)
  await m.check("1", "Z (zombie)", 1)
  await m.check("1/task/1", "Z (zombie)", 1)
  m.rows.reap(m.rows.root)
  await expect(m.text("1/stat")).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("typed rows and their own secondary images use the selected context across exec", async () => {
  const m = await machine()
  m.main().wake()
  m.spawn().park()
  const typed = m.rows.thread(m.rows.root, 9)
  for (const context of [20, 21])
    m.table.createProcess({
      context,
      task: { taskPid: 9 },
      caller: { ...ROOT_CALLER, contextKey: context },
    })
  m.rows.bindContext(typed, 20)
  m.main(typed, 20).park()
  m.spawn(typed, 20).wake()
  await m.check("1/task/9", "S (sleeping)", 1)
  await m.check("1/task/100", "S (sleeping)", 1)
  await m.check("1/task/101", "R (running)", 0)
  m.rows.bindContext(typed, 21)
  await m.check("1/task/9", "R (running)", 0)
  m.rows.exit(typed)
  await expect(m.text("1/task/101/stat")).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("an open stat or status finishes the old render after wake and refreshes at zero", async () => {
  const m = await machine()
  const leader = m.main()
  for (const name of ["stat", "status"]) {
    leader.park()
    const file = await m.engine.openPath(`/proc/1/${name}`, { access: "read" }, ROOT_CALLER)
    cleanup.push(() => file.close())
    const before = await m.text(`1/${name}`)
    expect(before).toContain(name === "stat" ? ") S " : "State:\tS (sleeping)")
    expect(await file.read(new Uint8Array(1))).toBe(1)
    leader.wake()
    expect(new TextDecoder().decode(await readAllBytes(file))).toBe(before.slice(1))
    await file.seek(0n, "start")
    const fresh = new TextDecoder().decode(await readAllBytes(file))
    expect(fresh).toBe(await m.text(`1/${name}`))
    expect(fresh).not.toBe(before)
  }
})

test("unbound, inactive, detached and aliased park lanes cannot impersonate the main image", async () => {
  const m = await machine()
  m.image().park()
  const leader = m.main()
  const short = new SharedArrayBuffer(PARK_LANE_BYTES - Int32Array.BYTES_PER_ELEMENT)
  const key = m.attach(short).view.laneId
  const reservation = m.threads.reserveThread(m.rows.root, 1)
  expect(() => m.threads.bindThread(reservation, { key, parkLane: short })).toThrow(
    expect.objectContaining({ errno: ProcessErrno.INVAL }),
  )
  const words = new Int32Array(short)
  Atomics.store(words, ParkLaneWord.PERMIT, PermitState.GRANTED)
  Atomics.store(words, ParkLaneWord.ACTIVITY, -key)
  m.attach(structuredClone(leader.parkLane))
  await m.check("1", "R (running)", 0)
  leader.park()
  await m.check("1", "S (sleeping)", 1)
  leader.finish()
  await m.check("1", "R (running)", 0)
  leader.park()
  await m.dispatcher.detachLaneSettled(leader.key)
  await m.check("1", "R (running)", 0)
})

test("the private fork child borrows the lane, never the parent's state, until handback", async () => {
  const m = await machine()
  const parent = m.table.requireProcess(1)
  const lane = m.main()
  const fork = m.table.enterForkChild(1, parent.incarnation, 12, 2, 0)
  m.dispatcher.bindLaneToForkChild(lane.key, fork)
  const child = m.table.requireProcess(12)
  lane.park()
  const file = await m.engine.openPath("/proc/self/status", { access: "read" }, child.caller)
  cleanup.push(() => file.close())
  expect(new TextDecoder().decode(await readAllBytes(file))).toContain("State:\tS (sleeping)")
  await m.check("1", "R (running)", 0)
  m.dispatcher.rebindLaneFromForkChild(fork.childContextKey, parent.contextKey)
  await m.table.exitForkChild(fork.childContextKey, ForkExitMode.EXIT)
  await m.check("1", "S (sleeping)", 1)
})

test("a wake during capture retries, persistent churn returns EAGAIN and a fresh read recovers", async () => {
  let change: ((parked: boolean) => void) | undefined
  const m = await machine((parked) => change?.(parked))
  const leader = m.main()
  leader.park()
  const read = () => m.source.getProcess(1, { sampleState: true })?.state
  change = leader.wake
  expect(read()).toBe("R")
  change = (parked) => (parked ? leader.wake() : leader.park())
  expect(() => read()).toThrow(expect.objectContaining({ errno: Errno.EAGAIN }))
  change = undefined
  leader.park()
  await m.check("1", "S (sleeping)", 1)
})

test("a typed task's exec or exit invalidates its sampled state even with an unchanged leader", async () => {
  let change: (() => void) | undefined
  const m = await machine(() => {
    const once = change
    change = undefined
    once?.()
  })
  const typed = m.rows.thread(m.rows.root, 9)
  m.table.createProcess({
    context: 20,
    task: { taskPid: 9 },
    caller: { ...ROOT_CALLER, contextKey: 20 },
  })
  m.rows.bindContext(typed, 20)
  m.main(typed, 20).park()
  const read = () => m.source.getProcess(9, { sampleState: true })
  expect(read()?.state).toBe("S")
  change = () => m.rows.bindContext(typed, 21)
  expect(read()).toBeUndefined()
  m.rows.bindContext(typed, 20)
  change = () => m.rows.exit(typed)
  expect(read()).toBeUndefined()
})

test("a new image cannot borrow a parked parent's activity or a predecessor's lane", async () => {
  const m = await machine()
  m.main().park()
  const child = m.rows.add(4, 5)
  await m.check("4", "R (running)", 0)
  // An attached context for a different owner cannot supply an image's state.
  m.rows.bindContext(child, 1)
  await m.check("4", "R (running)", 0)
  m.table.createProcess({
    context: 6,
    task: { taskPid: 1 },
    caller: { ...ROOT_CALLER, contextKey: 6 },
  })
  const admission = directoryState(m.rows.root).imageAdmission
  controlStore(admission, 0, -1)
  await m.check("1", "S (sleeping)", 1)
  m.rows.bindContext(m.rows.root, 6)
  controlStore(admission, 0, 2)
  await m.check("1", "R (running)", 0)
  const successor = m.image(6)
  m.threads.registerMain({ ...successor, handle: m.rows.root, generation: 2 })
  successor.park()
  m.threads.epochStopped(1, 1)
  await m.check("1", "S (sleeping)", 1)
})

test("only the task reading its own state is running during a fused or shared descriptor read", async () => {
  const m = await machine()
  const leader = m.main()
  const sibling = m.spawn()
  leader.park()
  sibling.park()
  const path = "/proc/self/task/100/status"
  const decoder = new TextDecoder()
  const read = async (guest: VfsGuestClient) => decoder.decode((await guest.readFile(path)).bytes)
  expect(await read(leader.guest)).toContain("State:\tS (sleeping)")
  expect(await read(sibling.guest)).toContain("State:\tR (running)")
  const fd = await leader.guest.open(path, { access: "read" })
  const pread = async (guest: VfsGuestClient) => {
    const target = new Uint8Array(512)
    return decoder.decode(target.subarray(0, await guest.read(fd, target, 0n)))
  }
  try {
    expect(await pread(sibling.guest)).toContain("State:\tR (running)")
    expect(await pread(leader.guest)).toContain("State:\tS (sleeping)")
    expect(m.source.taskCounts()).toEqual({ tasks: 2, running: 0 })
  } finally {
    await leader.guest.closeFd(fd)
  }
})

test("every live sibling writes through its own lane and loses that authority at retirement", async () => {
  const m = await machine()
  const main = m.main()
  const first = m.spawn()
  const other = m.spawn()
  const leaderFd = await main.guest.open("/proc/self/comm", { access: "write" })
  const memberFd = await first.guest.open("/proc/100/comm", { access: "write" })
  const bytes = (name: string) => new TextEncoder().encode(name)
  await other.guest.write(memberFd, bytes("original\n\\\0hidden"))
  await first.guest.write(leaderFd, bytes("leader"))
  expect(await m.text("1/comm")).toBe("leader\n")
  expect(await m.text("100/comm")).toBe("original\n\\\n")
  expect(await m.text("1/task/100/status")).toStartWith("Name:\toriginal\\n\\\\\n")
  expect(await m.text("101/comm")).toBe("\n")
  const read = await m.engine.openPath("/proc/100/comm", { access: "read" }, ROOT_CALLER)
  cleanup.push(() => read.close())
  expect(await read.read(new Uint8Array(1))).toBe(1)
  await main.guest.write(memberFd, bytes(""))
  expect(await m.text("1/task/100/comm")).toBe("\n")
  expect(new TextDecoder().decode(await readAllBytes(read))).toBe("riginal\n\\\n")
  m.threads.retire(first.key)
  await expect(first.guest.write(leaderFd, bytes("stale"))).rejects.toMatchObject({
    errno: Errno.ESRCH,
  })
  await expect(other.guest.write(memberFd, bytes(""))).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(await m.text("1/comm")).toBe("leader\n")
  await main.guest.closeFd(memberFd)
  await main.guest.closeFd(leaderFd)
})

test("an attachment must inherit from a current creator in the same context", async () => {
  const m = await machine()
  const leader = m.main()
  const other = m.table.createProcess({ context: 8, task: { taskPid: 8 } })
  const rejected = (context: number) => {
    expect(() => m.image(context, leader.key)).toThrow(
      expect.objectContaining({ errno: Errno.ESRCH }),
    )
  }
  rejected(other.context)
  await m.dispatcher.detachLaneSettled(leader.key)
  rejected(1)
  expect(m.source.getProcess(1)?.tids).toEqual([1])
})

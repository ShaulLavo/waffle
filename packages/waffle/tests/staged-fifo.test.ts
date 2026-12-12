import { ROOT_CALLER } from "../vfs/types.js"
import { ProcessTable } from "../proc/table.js"
import { Signal } from "../proc/types.js"
import { buildRootRecord } from "../proc/supervisor/helpers.js"
import { ProcessRetirement } from "../proc/supervisor/retirement.js"
import { StageCompletions } from "../vfs/kernel/stage-completions.js"
import { pipeFixture, PARENT } from "./fixtures/continuation-pipe.js"
import { FORK_TASK } from "./fixtures/continuation-stage.js"
import { until } from "./owner-spawn-vfs-fixture.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { OfdResourceKind } from "../vfs/kernel/ofd-resource-kind.js"
import { pipeReservation } from "../vfs/worker/pipe-ring-relay.js"
import { tryReadStream } from "./fixtures/relay-lanes.js"
import { afterEach, expect, test } from "bun:test"
import {
  DIRECTORY_MAX_ACTIVE,
  directoryState,
  directoryAdmissionVersion,
} from "../proc/directory.js"
import { PipeDirection } from "../core/slot-kind.js"
import { E2BIG, EINVAL, ENOENT, ENOTSUP, ENXIO, ESRCH } from "../core/control/errno.js"
import { RIGHTS_ALL, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { OpenAccess } from "../core/open-access.js"
import type { StageFileAction } from "../vfs/kernel/process-table.js"
import { Errno } from "../vfs/errno.js"
import { FD_RIGHT_READ } from "../vfs/kernel/slot-table.js"
import { GroupAdmission } from "../browser/process-broker/group-admission.js"
import { AuthorityOpcode } from "../vfs/transport/lane-layout.js"
import type { KernelLaneStep } from "../proc/owner/kernel-lane.js"
import {
  admissionWordView,
  makeS2a2OwnerEnv,
  packAdmission,
  readAdmission,
} from "./fixtures/s2a2-harness.js"

import { open, stagedFifo } from "./fixtures/staged-fifo.js"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
})

useGlobalWorkerRestore(afterEach)

const setup = (barriers?: Parameters<typeof stagedFifo>[1]) => stagedFifo(cleanup, barriers)

test("a staged nonblocking writer without a reader fails ENXIO and returns its admission", async () => {
  const { spawn, root, launches, errors } = await setup()
  expect(await spawn([{ ...open("/p", OpenAccess.WRITE), nonBlock: true }])).toBe(-ENXIO)
  expect(readAdmission(root.directory).active).toBe(0n)
  expect(launches).toEqual([])
  expect(errors).toEqual([])
})

test("independent spawns match on the same authority lane with the backstop disabled", async () => {
  const { spawn, root, parked, page, image, close, launches } = await setup()
  const wait = parked()
  const reader = spawn([open("/p", OpenAccess.READ)])
  expect(await wait).toBe(PipeDirection.WRITE)
  expect(launches).toHaveLength(0)
  expect(readAdmission(root.directory).active).toBe(1n)
  const writer = await spawn([open("/p", OpenAccess.WRITE)])
  expect(writer).toBeGreaterThan(0)
  expect(await reader).toBeGreaterThan(0)
  expect(launches).toHaveLength(2)
  expect(page.openers).toEqual([image.contextKey])
  await close()
})

test("an exact spawn gives the FIFO slot and binding the root's attenuated read grant", async () => {
  const { spawn, parent, env, close, launches } = await setup()
  const kernelFd = await parent.client.open("/", { access: OpenAccess.READ, directory: true })
  const pid = await spawn([{ ...open("/p", OpenAccess.READ), nonBlock: true }], {
    kernelFd,
    inherit: RIGHT_FD_READ,
  })
  expect(pid).toBeGreaterThan(0)
  const launch = launches[0]!
  if (launch.kind !== "spawn") throw new Error("Expected spawn")
  const binding = launch.transport.bindings.find((item) => item.fd === 0)!
  expect(binding).toMatchObject({ rightsBase: RIGHT_FD_READ, rightsInheriting: 0n })
  const resource = launch.transport.resources[binding.reference] as { kernelFd: number }
  expect(resource).toMatchObject({ kind: "vfs-staged", resource: "endpoint" })
  const slot = env.processTable.requireProcess(launch.contextKey).fds.require(resource.kernelFd)
  expect(slot.grant).toEqual({ base: RIGHT_FD_READ, inheriting: 0n })
  expect(slot.ofd.nonBlock).toBe(true)
  await close()
})

function marker(path: string, targetFd: number) {
  return {
    ...open(path, OpenAccess.WRITE, targetFd),
    options: { access: OpenAccess.WRITE, create: true, exclusive: true },
  }
}

test("a private stage resumes twice, follows the inode across rename, and runs each action once", async () => {
  const { env, child, image, spawn, fifo, parked, parent, close, calls } = await setup()
  await fifo("/q")
  await parent.client.mkdir("/sub")
  const first = parked()
  const result = spawn([
    marker("/before", 1),
    open("/p", OpenAccess.WRITE, 2),
    { kind: "chdir", path: "/sub" },
    marker("between", 3),
    open("../q", OpenAccess.READ, 4),
    marker("after", 5),
  ])
  expect(await first).toBe(PipeDirection.READ)
  const table = env.processTable
  expect(() => table.claimSpawned(child, "adopt", image.contextKey, image.caller)).toThrow()
  table.publishProcess(child)
  expect(table.requireProcess(child).staged).toBe(true)
  expect(table.requireProcess(child).fds.get(2)).toBeUndefined()
  await parent.client.stat("/before")
  await expect(parent.client.stat("/sub/between")).rejects.toMatchObject({ errno: Errno.ENOENT })
  await parent.client.rename("/p", "/moved")
  await fifo("/p")
  const second = parked()
  const reader = await parent.client.open("/moved", { access: OpenAccess.READ })
  await parent.client.closeFd(reader)
  expect(await second).toBe(PipeDirection.WRITE)
  await parent.client.stat("/sub/between")
  await expect(parent.client.stat("/sub/after")).rejects.toMatchObject({ errno: Errno.ENOENT })
  const writer = await parent.client.open("/q", { access: OpenAccess.WRITE })
  await parent.client.closeFd(writer)
  expect(await result).toBeGreaterThan(0)
  await parent.client.stat("/sub/after")
  expect(await table.reconstructCwd(child)).toBe("/sub")
  expect(await table.reconstructCwd(image.contextKey)).toBe("/")
  expect(calls.filter((op) => op === AuthorityOpcode.COLLECT_STAGED)).toHaveLength(1)
  await close()
})

function holdCollection() {
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const lane = (step: KernelLaneStep, opcode: number) => {
    if (step !== "publishing" || opcode !== AuthorityOpcode.COLLECT_STAGED) return
    paused.resolve()
    return resume.promise
  }
  return { lane, paused: paused.promise, resume: resume.resolve }
}

test("a matched writer closes before delayed collection and the first failure survives retirement", async () => {
  const hold = holdCollection()
  const { spawn, child, parent, env, parked, page, close, root, image } = await setup(hold)
  const parentContext = image.contextKey
  const kernelFd = await parent.client.open("/", { access: OpenAccess.READ, directory: true })
  const waiting = parked()
  const stage = spawn(
    [
      open("/p", OpenAccess.WRITE),
      open("/missing", OpenAccess.READ, 1),
      marker("/never", 2),
      { kind: "dup2", oldFd: 77, newFd: 2 },
    ],
    { kernelFd, inherit: RIGHTS_ALL },
  )
  expect(await waiting).toBe(PipeDirection.READ)
  const fd = await parent.client.open("/p", { access: OpenAccess.READ })
  try {
    await hold.paused
    expect(env.processTable.getProcess(child)).toBeUndefined()
    expect(readAdmission(root.directory).active).toBe(1n)
    const pipe = Array.from(page.pipes.values())[0]!
    const resource = env.processTable.requireProcess(parentContext).fds.require(fd).ofd.resource
    if (resource.kind !== OfdResourceKind.PIPE_END || !resource.fifo)
      throw new Error("Expected FIFO")
    const direction = PipeDirection.READ
    const ring = resource.fifo.ring(direction)!
    expect(tryReadStream(pipe.shared.view(pipeReservation({ ring, direction })))).toBe(0)
    await expect(parent.client.stat("/never")).rejects.toMatchObject({ errno: Errno.ENOENT })
  } finally {
    hold.resume()
  }
  expect(await stage).toBe(-ENOENT)
  await parent.client.closeFd(fd)
  await close()
})

test("a retired success returns ESRCH, then the same lane still collects another waiter", async () => {
  const hold = holdCollection()
  const { spawn, env, child, close, parked, fifo, parent } = await setup(hold)
  await fifo("/q")
  const gate = parked()
  const next = spawn([open("/q", OpenAccess.READ)])
  await gate
  const stale = spawn([open("/p", OpenAccess.READWRITE)])
  try {
    await hold.paused
    await env.processTable.exitProcess(child + 1)
  } finally {
    hold.resume()
  }
  expect(await stale).toBe(-ESRCH)
  const writer = await parent.client.open("/q", { access: OpenAccess.WRITE })
  await parent.client.closeFd(writer)
  expect(await next).toBeGreaterThan(0)
  await close()
})

test("two parked spawns sleep between scans while ordinary stages and exits make progress", async () => {
  const { env, kernel, child, spawn, fifo, parent, parked, close, calls, image } = await setup()
  await fifo("/q")
  const one = parked()
  const p = spawn([open("/p", OpenAccess.READ)])
  await one
  const two = parked()
  const q = spawn([open("/q", OpenAccess.WRITE)])
  await two
  const independent = child + 20
  await kernel.stageContext({
    parentContext: image.contextKey,
    childContext: independent,
    actions: [marker("/file", 5)],
  })
  await kernel.exitProcess(independent)
  expect(env.processTable.getProcess(independent)).toBeUndefined()
  // Independent guest round trips give a runaway collector ample opportunity to issue more scans.
  for (let i = 0; i < 12; i++) await parent.client.stat("/file")
  const scans = () => calls.filter((op) => op === AuthorityOpcode.STAGED_READY).length
  const before = scans()
  expect(before).toBeGreaterThan(0)
  for (let i = 0; i < 12; i++) await parent.client.stat("/file")
  expect(scans()).toBe(before)
  const read = await parent.client.open("/q", { access: OpenAccess.READ })
  await parent.client.closeFd(read)
  expect(await q).toBeGreaterThan(0)
  const write = await parent.client.open("/p", { access: OpenAccess.WRITE })
  await parent.client.closeFd(write)
  expect(await p).toBeGreaterThan(0)
  await close()
})

test("FIFO intent stays private to spawn and an ordinary spawn pays no collector turn", async () => {
  const { kernel, image, child, spawn, close, calls } = await setup()
  await expect(
    kernel.stageContext({
      parentContext: image.contextKey,
      childContext: child + 1,
      actions: [open("/p", OpenAccess.READWRITE)],
    }),
  ).rejects.toMatchObject({ errno: ENOTSUP })
  expect(await spawn([marker("/regular", 1)])).toBeGreaterThan(0)
  expect(calls).toEqual([AuthorityOpcode.STAGE_CONTEXT, AuthorityOpcode.STAGE_CONTEXT])
  await close()
})

test("a fork or retained close-on-exec table cannot request pending spawn actions", async () => {
  const { kernel, image, child, env, close } = await setup()
  for (const options of [{ sameTask: true }, { dropCloexec: false }]) {
    await expect(
      kernel.stageSpawnContext(
        {
          parentContext: image.contextKey,
          childContext: child,
          actions: [open("/p", OpenAccess.READWRITE)],
          ...options,
        },
        () => new AbortController().signal,
      ),
    ).rejects.toMatchObject({ errno: EINVAL })
    expect(env.processTable.getProcess(child)).toBeUndefined()
  }
  await close()
})

test("an oversized collected reply releases every FIFO alias before returning E2BIG", async () => {
  const { spawn, env, child, close } = await setup()
  const actions: StageFileAction[] = [open("/p", OpenAccess.READWRITE)]
  for (let fd = 1; fd < 2400; fd++) actions.push({ kind: "dup2", oldFd: 0, newFd: fd })
  expect(await spawn(actions)).toBe(-E2BIG)
  expect(env.processTable.getProcess(child)).toBeUndefined()
  await close()
})

test("rights of zero, close-on-exec and replacement survive a FIFO rendezvous", async () => {
  const { spawn, env, child, close, page } = await setup()
  const rw = open("/p", OpenAccess.READWRITE, 5)
  expect(
    await spawn([
      marker("/first", 5),
      { ...rw, rights: 0n },
      { ...rw, targetFd: 6, cloexec: true },
    ]),
  ).toBeGreaterThan(0)
  const { fds } = env.processTable.requireProcess(child)
  expect(fds.require(5).grant).toEqual({ base: 0n, inheriting: 0n })
  expect(fds.require(5).rights).toBe(0n)
  expect(fds.get(6)).toBeUndefined()
  await close()
  expect(page.released).toBe(4)
})

test("a cancellation before the pending acknowledgement retires by the acknowledged key", async () => {
  const publishing = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const { spawn, image, child, env, close, calls } = await setup({
    lane(step, opcode) {
      if (step !== "publishing" || opcode !== AuthorityOpcode.STAGE_CONTEXT) return
      publishing.resolve()
      return proceed.promise
    },
  })
  const stage = spawn([open("/p", OpenAccess.WRITE)])
  await publishing.promise
  image.retired = true
  proceed.resolve()
  expect(await stage).toBe(-ESRCH)
  expect(calls).toEqual([AuthorityOpcode.STAGE_CONTEXT, AuthorityOpcode.RETIRE_CONTEXT])
  expect(env.processTable.getProcess(child)).toBeUndefined()
  await close()
})

test("cancelling during CREATE frees admission and the late mapping returns to the page", async () => {
  const creating = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const { spawn, image, page, kernel, env, child, root, close } = await setup()
  page.gate = proceed.promise
  page.onCreate = creating.resolve
  page.onEnd = ended.resolve
  const stage = spawn([open("/p", OpenAccess.READWRITE)])
  try {
    await creating.promise
    await kernel.exitProcess(child + 20)
    image.spawnCancel!.abort()
    expect(await stage).toBe(-ESRCH)
    expect(env.processTable.getProcess(child)).toBeUndefined()
    expect(readAdmission(root.directory).active).toBe(0n)
    expect(page.created).toBe(0)
  } finally {
    proceed.resolve()
  }
  await ended.promise
  await close()
  expect(page.endedUsers).toHaveLength(1)
})

test("cancelling while collection is in flight releases the matched end once", async () => {
  const hold = holdCollection()
  const { spawn, image, close, page, launches } = await setup(hold)
  const stage = spawn([open("/p", OpenAccess.READWRITE)])
  await hold.paused
  image.spawnCancel!.abort()
  hold.resume()
  expect(await stage).toBe(-ESRCH)
  await close()
  expect(launches).toHaveLength(0)
  expect(page.released).toBe(2)
})

test("retirement between collection and commit still joins a keyed rollback", async () => {
  const held = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const { spawn, image, calls, close, launches } = await setup({
    owner(step) {
      if (step !== "cloned") return
      held.resolve()
      return resume.promise
    },
  })
  const stage = spawn([open("/p", OpenAccess.READWRITE)])
  await held.promise
  image.retired = true
  resume.resolve()
  expect(await stage).toBe(-ESRCH)
  expect(calls.at(-1)).toBe(AuthorityOpcode.RETIRE_CONTEXT)
  expect(launches).toHaveLength(0)
  await close()
})

test("fencing a lost lane reaps a blocked stage but only kernel stop releases the owner's stamp", async () => {
  const held = Promise.withResolvers<void>()
  const { spawn, kernel, env, child, laneId, root, parked, close } = await setup({
    lane(step) {
      if (step === "held") held.resolve()
    },
  })
  const wait = parked()
  const stage = spawn([open("/p", OpenAccess.READ)])
  await wait
  kernel.notifyOwnerLost()
  await held.promise
  await env.spawns.handle({ id: 0, type: "fenceSpawnLane", laneId }, 0)
  expect(env.processTable.getProcess(child)).toBeUndefined()
  expect(readAdmission(root.directory).active).toBe(1n)
  await kernel.stopped()
  expect(await stage).toBeLessThan(0)
  await close()
})

test("the last active unit refuses new work, then rollback wakes group admission", async () => {
  const { root, image, parked, spawn, kernel, close, child, env } = await setup()
  const directory = root.directory
  const word = admissionWordView(directory)
  Atomics.store(word, 0, packAdmission(0n, 0n, DIRECTORY_MAX_ACTIVE - 1n))
  const wait = parked()
  const stage = spawn([open("/p", OpenAccess.READ)])
  await wait
  expect(readAdmission(directory).active).toBe(DIRECTORY_MAX_ACTIVE)
  expect(await spawn([])).toBe(-ENOTSUP)
  // The unrelated units leave. The parked spawn alone still prevents a same-root exec commit.
  Atomics.store(word, 0, packAdmission(1n, 0n, 1n))
  expect(() => directoryAdmissionVersion(directory)).toThrow(
    expect.objectContaining({ errno: ENOTSUP }),
  )
  const other = makeS2a2OwnerEnv().root.directory
  expect(directoryAdmissionVersion(other)).toBeDefined()
  const wake = Promise.withResolvers<void>()
  const group = new GroupAdmission(() => true, wake.resolve, wake.reject)
  try {
    expect(group.commit(directory)).toBe(false)
    await kernel.exitProcess(child + 10)
    image.spawnCancel!.abort()
    expect(await stage).toBe(-ESRCH)
    await wake.promise
    expect(env.processTable.getProcess(child)).toBeUndefined()
    expect(group.commit(directory)).toBe(true)
    expect(directoryAdmissionVersion(directory)).toBeDefined()
  } finally {
    group.close()
  }
  await close()
})

test("failed cleanup stays joinable without replacing the original FIFO error", async () => {
  const f = await pipeFixture(cleanup, { rejectRelease: true })
  await f.env.engine.createFifoNode(
    new TextEncoder().encode("/p"),
    ROOT_CALLER,
    undefined,
    false,
    0o666,
  )
  const context = PARENT + 1
  const stage = f.kernel.stageSpawnContext(
    {
      parentContext: PARENT,
      childContext: context,
      task: FORK_TASK,
      sourceFds: [f.write],
      actions: [{ ...open("/p", OpenAccess.WRITE, 10), nonBlock: true }],
    },
    () => new AbortController().signal,
  )
  await f.afterHold()
  await f.retiring
  f.release()
  await expect(stage).rejects.toMatchObject({ errno: ENXIO })
  await expect(f.kernel.retireContext({ contextKey: BigInt(context) })).rejects.toThrow()
  expect(f.retired).toEqual(f.acquired)
  expect(f.faults).toHaveLength(1)
})

test("failure completion belongs to one attachment, is consumed once and drains on fence", async () => {
  const { env, image, child } = await setup()
  const ready = Promise.withResolvers<void>()
  const owner = new StageCompletions(env.processTable, ready.resolve)
  const other = new StageCompletions(env.processTable, () => {})
  const fail = (childContext: number) =>
    owner.start({
      parentContext: image.contextKey,
      childContext,
      port: 10,
      actions: [{ ...open("/p", OpenAccess.WRITE), nonBlock: true }],
    })
  const key = BigInt(child)
  await fail(child)
  await ready.promise
  expect(Array.from(owner.ready())).toEqual([key])
  const missing = expect.objectContaining({ errno: Errno.ESRCH })
  expect(() => other.collect(key)).toThrow(missing)
  expect(() => owner.collect(key)).toThrow(expect.objectContaining({ errno: Errno.ENXIO }))
  expect(() => owner.collect(key)).toThrow(missing)
  await fail(child + 1)
  await until(() => Array.from(owner.ready()).length > 0, "second failed stage")
  owner.close()
  expect(Array.from(owner.ready())).toEqual([])
})

test("a release wake prunes a retired fatal signal even with no new process or broker pump", async () => {
  const { root, image, kernel, child, spawn, parked, close } = await setup()
  const table = new ProcessTable()
  const row = directoryState(root)
  table.createJob(root.pid, true, row.job)
  const record = buildRootRecord(root.pid, row.job, "/", {}, row.signals, root)
  table.insert(record, true)
  const retirement = new ProcessRetirement(
    table,
    {},
    {
      disposed: () => false,
      recordKill() {},
      releaseImage: () => record.image.descriptors.dispose(),
      jobIsEmpty: () => false,
      killJob() {},
      reapJob() {},
      safely: (op) => op(),
      report(error) {
        throw error
      },
    },
  )
  const wait = parked()
  const stage = spawn([open("/p", OpenAccess.WRITE)])
  await wait
  await kernel.exitProcess(child + 10)
  retirement.finish(root.pid, { kind: "signaled", code: Signal.SIGTERM })
  table.remove(root.pid)
  expect(retirement.fatalLogicalSignal(root.pid)).toBe(Signal.SIGTERM)
  image.spawnCancel!.abort()
  expect(await stage).toBe(-ESRCH)
  await until(() => retirement.fatalLogicalSignal(root.pid) === undefined, "fatal pruning")
  await close()
})

test("a sealed takeover drain aborts a pending stage without waiting for the owner to collect", async () => {
  const { env, spawn, parked, child, parent, close } = await setup()
  const wait = parked()
  const stage = spawn([open("/p", OpenAccess.READ), marker("/never", 1)])
  await wait
  await env.dispatcher.drain()
  expect(env.processTable.getProcess(child)).toBeDefined()
  env.dispatcher.sealAdmission(true)
  try {
    env.dispatcher.interruptActiveRequests()
    await env.dispatcher.drain()
    expect(env.processTable.getProcess(child)).toBeUndefined()
  } finally {
    env.dispatcher.sealAdmission(false)
  }
  expect(await stage).toBeLessThan(0)
  await expect(parent.client.stat("/never")).rejects.toMatchObject({ errno: Errno.ENOENT })
  await close()
})

test("a read-only kernel grant bounds exact FIFO and regular-file read-write actions", async () => {
  const { spawn, parent, env, close, launches } = await setup()
  const root = await parent.client.open("/", { access: OpenAccess.READ, directory: true })
  const file = await parent.client.open("/file", { access: OpenAccess.READWRITE, create: true })
  await parent.client.closeFd(file)
  const actions = ["/p", "/file"].map((path, target) => ({
    ...open(path, OpenAccess.READWRITE, target),
    rights: FD_RIGHT_READ,
  }))
  expect(await spawn(actions, { kernelFd: root, inherit: RIGHTS_ALL })).toBeGreaterThan(0)
  const launch = launches[0]!
  if (launch.kind !== "spawn") throw new Error("Expected spawn")
  const slots = env.processTable.requireProcess(launch.contextKey).fds
  for (const fd of [0, 1]) {
    const binding = launch.transport.bindings.find((item) => item.fd === fd)!
    const resource = launch.transport.resources[binding.reference] as { kernelFd: number }
    const slot = slots.require(resource.kernelFd)
    const direction = RIGHT_FD_READ | RIGHT_FD_WRITE
    expect(slot.rights).toBe(FD_RIGHT_READ)
    expect(slot.grant.base & direction).toBe(RIGHT_FD_READ)
    expect(binding.rightsBase & direction).toBe(RIGHT_FD_READ)
    expect(binding.rightsInheriting).toBe(0n)
  }
  await close()
})

import { afterEach, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController } from "../proc/pipes.js"
import {
  abortDirectoryFork,
  directoryState,
  findDirectoryProcess,
  reserveDirectoryForkRow,
} from "../proc/directory.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import type { LaneKernel } from "../proc/owner/kernel-lane.js"
import {
  prepareSpawnResources,
  releasePreparedResources,
  runStagePhase,
} from "../proc/owner/spawn.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"
import { JobLifetime, ProcessErrno } from "../proc/types.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { HeldEndpointKind, type EndpointHoldHooks } from "../vfs/kernel/endpoint-holds.js"
import { StageActionKind } from "../vfs/kernel/stage-action-kind.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsOwnerLostError } from "../vfs/transport/index.js"
import { ROOT_CALLER, type CallerContext, type InodeId } from "../vfs/types.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import { PipeRingEventType, type KernelEventSink } from "../vfs/worker/protocol.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { FORK_TASK } from "./fixtures/continuation-stage.js"
import { tryReadStream } from "./fixtures/relay-lanes.js"
import { createKernelEnv } from "./helpers/authority-kernel-env.js"

const PARENT = 21
const CHILD = 22
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function servedPipe() {
  const pipe = new PipeController({ capacity: 64 })
  const reader = pipe.retain(PARENT, PipeDirection.READ)
  const writer = pipe.retain(PARENT, PipeDirection.WRITE)
  const faults: string[] = []
  const emit: KernelEventSink = (event) => {
    if (event.type === PipeRingEventType.REQUEST) page.answered(event.request, pipe.sharedHandle())
    if (event.type === PipeRingEventType.FAULT) faults.push(event.message)
  }
  const page = new PageRequests(() => emit)
  const relay = new KernelEndpointHolds(
    () => emit,
    () => true,
    page,
  )
  relay.serve()
  return { pipe, reader, writer, faults, relay, page }
}

function startStage(kernel: LaneKernel, results: string[]) {
  const { root, image, pipes, identities } = makeS2a2OwnerEnv({
    capacity: 2,
    contextKey: PARENT,
    pidStart: FORK_TASK.taskPid - 1,
  })
  const child = reserveForkChild(image.root)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, CHILD)
  const job = directoryState(root).job
  const prepared = prepareSpawnResources(
    image,
    child.pid,
    job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    undefined,
    {
      executable: "/sh",
      argv: ["sh"],
      env: {},
      job,
      cwd: "/",
      exactDescriptors: true,
      fds: [],
      resources: [],
      bindings: [],
      launchData: false,
    },
  )
  const errors: unknown[] = []
  const host = {
    kernel,
    launch() {
      throw new Error("unexpected launch")
    },
    report(error: unknown) {
      errors.push(error)
    },
  }
  const stage = runStagePhase(
    image,
    prepared,
    undefined,
    true,
    host,
    {},
    { dropCloexec: false },
  ).then(
    () => {
      throw new Error("a failed stage published its result")
    },
    (error: unknown) => {
      results.push("stage")
      return error
    },
  )
  async function rollback() {
    const released = await releasePreparedResources(prepared, true, undefined, true, host)
    expect(pipes.enrolledPids()).toEqual([root.pid])
    expect(findDirectoryProcess(root, child.pid)).toBeUndefined()
    if (released) return abortDirectoryFork(child)
    expect(errors).toHaveLength(1)
    expect(() => reserveDirectoryForkRow(root.directory, identities.pid())).toThrow(
      expect.objectContaining({ errno: ProcessErrno.AGAIN }),
    )
    return false
  }
  return { stage, rollback }
}

async function pipeFixture(options: { late?: boolean; rejectRelease?: boolean }) {
  const { pipe, reader, writer, faults, relay, page } = servedPipe()
  const held = Promise.withResolvers<void>()
  const retiring = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const parentReleased = Promise.withResolvers<void>()
  const acquired: bigint[] = []
  const retired: bigint[] = []
  const hooks: EndpointHoldHooks = {
    holdsEndpoints: () => true,
    ended: (id) => relay.ended(id),
    async inherit(source, pid, holdId) {
      if (source.direction === PipeDirection.READ)
        throw new VfsErrnoError(Errno.EAGAIN, "refused reader")
      const ring = await relay.inherit(source, pid, holdId)
      acquired.push(holdId)
      held.resolve()
      if (options.late) await proceed.promise
      return ring
    },
    async retire(end) {
      if (end.kind !== HeldEndpointKind.PIPE_RING) return relay.retire(end)
      if (end.ring.pid === PARENT) {
        await relay.retire(end)
        parentReleased.resolve()
        return
      }
      retired.push(end.holdId)
      await end.unpinned
      retiring.resolve()
      await release.promise
      return relay.retire(end)
    },
  }
  const env = await createKernelEnv({ endpointHolds: hooks })
  cleanup.push(async () => {
    proceed.resolve()
    release.resolve()
    pipe.revoke(FORK_TASK.taskPid)
    reader.close()
    pipe.revoke(PARENT)
    page.stop()
    if (options.rejectRelease) {
      await expect(env.dispose()).rejects.toThrow("not served to the kernel")
      return
    }
    await env.dispose()
  })
  const table = env.processTable
  const caller = { ...ROOT_CALLER, contextKey: PARENT }
  const parent = env.attachGuest(caller).client
  const { kernel } = await env.attachAuthority()
  const source = table.requireProcess(PARENT).fds
  const [read, write] = source.installPipe({
    cloexec: true,
    readBase: RIGHT_FD_READ,
    writeBase: RIGHT_FD_WRITE,
    rings: [
      { ring: reader.kernelEndpoint.ring!, installer: PARENT },
      { ring: writer.kernelEndpoint.ring!, installer: PARENT },
    ],
  })
  writer.kernelEndpoint.hold!()
  const alias = source.dup(write)
  // The writer and its alias precede the refused reader in the clone.
  const moved = source.dup(read)
  source.close(read)
  const slots = parent.listSlots()
  async function afterHold() {
    await held.promise
    if (!options.rejectRelease) return
    relay.ended(acquired[0]!)
    page.stop()
  }
  return {
    env,
    afterHold,
    table,
    kernel,
    acquired,
    retired,
    faults,
    parent,
    slots,
    reader,
    parentReleased: parentReleased.promise,
    moved,
    write,
    alias,
    proceed: proceed.resolve,
    retiring: retiring.promise,
    release: release.resolve,
  }
}

async function rollbackFixture(options: { late?: boolean; rejectRelease?: boolean } = {}) {
  const f = await pipeFixture(options)
  const results: string[] = []
  const attempt = startStage(f.kernel, results)
  await f.afterHold()
  return { ...f, ...attempt, results }
}

test("vfs-stage-failure: one hold per writer description, EAGAIN only after its release", async () => {
  const f = await rollbackFixture()
  await f.retiring
  expect(f.results).toEqual([])
  expect(f.acquired).toHaveLength(1)
  expect(f.retired).toEqual(f.acquired)
  expect(f.table.getProcess(CHILD)).toBeUndefined()
  expect(f.parent.listSlots()).toEqual(f.slots)
  expect(f.parent.readSlot(f.alias)?.descId).toBe(f.parent.readSlot(f.write)?.descId)
  expect(f.parent.readSlot(f.moved)).toBeDefined()
  await f.parent.closeFd(f.write)
  await f.parent.closeFd(f.alias)
  await f.parentReleased
  expect(tryReadStream(f.reader)).toBe(-EAGAIN)
  f.release()
  expect(await f.stage).toMatchObject({ errno: ProcessErrno.AGAIN })
  expect(tryReadStream(f.reader)).toBe(0)
  expect(await f.rollback()).toBe(true)
  expect(f.retired).toEqual(f.acquired)
  expect(f.faults).toEqual([])
})

for (const late of [false, true]) {
  test(`a rejected release stays failed by number and key (reservation after exit: ${late})`, async () => {
    const f = await rollbackFixture({ late, rejectRelease: true })
    if (!late) await f.retiring
    const exiting = f.table.retireContext(CHILD).then(
      () => f.results.push("retired"),
      (error: unknown) => error,
    )
    f.proceed()
    await f.retiring
    expect(f.results).toEqual([])
    f.release()
    expect(await exiting).toBeInstanceOf(Error)
    expect(await f.stage).not.toMatchObject({ errno: ProcessErrno.AGAIN })
    expect(f.retired).toEqual(f.acquired)
    expect(f.faults).toHaveLength(1)
    expect(await f.rollback()).toBe(false)
    await expect(f.kernel.retireContext({ contextKey: BigInt(CHILD) })).rejects.toThrow()
  })
}

for (const action of [false, true]) {
  test(`spawn keeps the ${action ? "file action" : "pipe inheritance"} errno when rollback fails`, async () => {
    const f = await pipeFixture({ rejectRelease: true })
    const stage = action
      ? f.kernel.stageContext({
          parentContext: PARENT,
          childContext: CHILD,
          task: FORK_TASK,
          sourceFds: [f.write],
          actions: [{ kind: StageActionKind.FCHDIR, fd: f.moved }],
        })
      : f.kernel.spawnFds(PARENT, CHILD, [f.write, f.moved], FORK_TASK)
    const reply = stage.catch((error: unknown) => error)
    await f.afterHold()
    await f.retiring
    f.release()
    expect(await reply).toMatchObject({ errno: action ? ProcessErrno.BADF : ProcessErrno.AGAIN })
    expect(f.parent.listSlots()).toEqual(f.slots)
    expect(f.faults).toHaveLength(1)
    await expect(f.kernel.retireContext({ context: CHILD })).rejects.toThrow()
    await expect(f.kernel.retireContext({ contextKey: BigInt(CHILD) })).rejects.toThrow()
    expect(f.retired).toEqual(f.acquired)
  })
}

async function failedRetirement() {
  const f = await rollbackFixture({ rejectRelease: true })
  await f.retiring
  f.release()
  await f.stage
  const failure = await f.table.retireContext(CHILD).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  return { ...f, failure }
}

test("exitAll joins another context's last descriptor drop after a staged release failed", async () => {
  const f = await failedRetirement()
  const writer = f.table.requireProcess(PARENT).fds.require(f.write).ofd
  writer.pinIo()
  const outcomes: unknown[] = []
  const exit = f.table.exitAll().then(
    () => outcomes.push(undefined),
    (error: unknown) => outcomes.push(error),
  )
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(writer.isClosed).toBe(true)
    expect(outcomes).toEqual([])
  } finally {
    await writer.unpinIo()
    await exit
  }
  expect(outcomes).toEqual([f.failure])
  expect(f.retired).toEqual(f.acquired)
})

class PendingLookup extends TmpfsDriver {
  readonly entered = Promise.withResolvers<void>()
  readonly resumeLookup = Promise.withResolvers<void>()

  override async lookup(caller: CallerContext, directory: InodeId, name: Uint8Array) {
    this.entered.resolve()
    await this.resumeLookup.promise
    return super.lookup(caller, directory, name)
  }
}

for (const ownerLost of [false, true]) {
  test(`${ownerLost ? "supervisor termination" : "close"} wakes the guest and joins its request before reporting a failed stage`, async () => {
    const f = await failedRetirement()
    const { dispatcher, supervisor, engine } = f.env
    const driver = new PendingLookup({ rootMode: 0o755 })
    await f.parent.mkdir("/pending")
    await engine.mount({ at: "/pending", driver, type: "tmpfs" })
    const request = f.parent.stat("/pending/item").catch((error: unknown) => error)
    await driver.entered.promise
    try {
      if (ownerLost) supervisor.terminateOwner("test owner loss")
      const outcomes: unknown[] = []
      const close = dispatcher.close().then(
        () => outcomes.push(undefined),
        (error: unknown) => outcomes.push(error),
      )
      expect(await request).toBeInstanceOf(VfsOwnerLostError)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(outcomes).toEqual([])
      driver.resumeLookup.resolve()
      await close
      expect(outcomes).toEqual([f.failure])
      await expect(dispatcher.close()).rejects.toBe(f.failure)
      expect(f.faults).toHaveLength(1)
      expect(f.retired).toEqual(f.acquired)
    } finally {
      driver.resumeLookup.resolve()
    }
  })
}

test("supervisor termination observes cleanup failure even when no caller is waiting", async () => {
  const f = await failedRetirement()
  const { dispatcher, supervisor } = f.env
  const unhandled: unknown[] = []
  const record = (error: unknown) => unhandled.push(error)
  process.on("unhandledRejection", record)
  try {
    supervisor.terminateOwner()
    // Let the runtime report unattended rejections before close attaches a handler.
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.table.getProcess(PARENT)).toBeUndefined()
    expect(unhandled).toEqual([])
    await expect(dispatcher.close()).rejects.toBe(f.failure)
    expect(f.faults).toHaveLength(1)
  } finally {
    process.off("unhandledRejection", record)
  }
})

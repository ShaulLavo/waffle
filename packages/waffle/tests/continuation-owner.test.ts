import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { EAGAIN, EINTR, ENOMEM, ENOSYS } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { PARK_LANE_BYTES, parkLaneUserTicks, PermitState } from "../core/control/park-lane.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import { controlLoad } from "../proc/control.js"
import { directoryGroupMembers, returnDirectoryProcess } from "../proc/directory.js"
import { RunState } from "../proc/directory/admission.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeOwnerReleaseStartStatus, encodeOwnerSetpgid } from "../proc/owner/request-codec.js"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import {
  wakeParkWord,
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
} from "../proc/signals.js"
import { ProcessErrno, ProcessExitKind, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import {
  continuationBody,
  continuationOwner,
  finish,
  permit,
  reserve,
  result,
} from "./fixtures/continuation-owner.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"
import { PARENT, pipeFixture } from "./fixtures/continuation-pipe.js"
import { eventually, TEST_CAP_MS, tryReadStream } from "./fixtures/relay-lanes.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

type Fixture = Awaited<ReturnType<typeof continuationOwner>>
type Ticket = Fixture["tickets"][number]

function released(owner: Fixture, attempt: Ticket) {
  const { pid, contextKey } = attempt.reservation
  expect(owner.lookup(pid)).toBeUndefined()
  expect(owner.procfs.getProcess(pid)).toBeUndefined()
  expect(owner.env.processTable.getProcess(contextKey)).toBeUndefined()
  expect(owner.pipes.enrolledPids()).not.toContain(pid)
  expect(readAdmission(owner.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  expect(attempt.rollbacks).toHaveLength(1)
  expect(attempt.adoptions).toEqual([])
  expect(owner.errors).toEqual([])
}

test("an owner without a continuation page refuses before allocating a child", async () => {
  const f = await continuationOwner(cleanup, { disabled: true })
  const { lane } = f.main
  const before = Array.from(new Int32Array(f.leader.identity))
  expect(await result(lane, reserve(lane))).toBe(-ENOSYS)
  expect(Array.from(new Int32Array(f.leader.identity))).toEqual(before)
  expect(f.tickets).toEqual([])
  expect(f.pipes.enrolledPids()).toEqual([f.leader.pid])
})

for (const ack of [false, true]) {
  test(`stop-ready: READY disarms expiry through ${ack ? "a completed stop" : "an incomplete stop"}`, async () => {
    const f = await continuationOwner(cleanup)
    const { id, ready, attempt } = await f.restoring()
    await f.stop(ack)
    ready()
    expect(f.deadlines[0]!.cancelled).toBe(true)
    f.deadlines[0]!.expire()
    expect(f.lookup(attempt.reservation.pid)).toBeUndefined()
    expect(f.main.lane.result(id)).toBeUndefined()
    expect(permit(attempt.child)).toBe(PermitState.PENDING)
    f.signal(Signal.SIGCONT)
    expect(await result(f.main.lane, id)).toBe(attempt.reservation.pid)
    ready()
    f.signal(Signal.SIGCONT)
    expect(attempt.adoptions).toEqual([attempt.reservation.pid])
    expect(permit(attempt.child)).toBe(PermitState.GRANTED)
    expect(attempt.rollbacks).toEqual([])
  })
}

test("stale-ready: expiry wins, and a late READY cannot publish the next attempt", async () => {
  const f = await continuationOwner(cleanup)
  const first = await f.restoring()
  f.deadlines[0]!.expire()
  first.ready()
  expect(await result(f.main.lane, first.id)).toBe(-EAGAIN)
  expect(permit(first.attempt.child)).toBe(PermitState.REVOKED)
  released(f, first.attempt)
  const next = await f.restoring()
  first.ready()
  first.attempt.fail(new Error("late notification"))
  expect(f.main.lane.result(next.id)).toBeUndefined()
  expect(permit(next.attempt.child)).toBe(PermitState.PENDING)
  next.ready()
  next.ready()
  expect(await result(f.main.lane, next.id)).toBe(next.attempt.reservation.pid)
  expect(next.attempt.adoptions).toEqual([next.attempt.reservation.pid])
})

test("hidden: a staged image cannot be found, waited on, signalled, or run", async () => {
  const f = await continuationOwner(cleanup)
  const { ready, attempt, id } = await f.restoring()
  const { pid } = attempt.reservation
  const { directory } = f.leader
  const pgid = controlLoad(f.main.row.membership)
  const wait = () =>
    waitIdDirectory(
      directory,
      f.leader.pid,
      WaitIdType.P_PID,
      pid,
      WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
      () => pgid,
      () => {},
    )
  expect(wait).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
  expect(f.signal(Signal.SIGKILL, pid)).toMatchObject({ found: false, delivered: false })
  expect(f.procfs.listPids()).not.toContain(pid)
  expect(f.procfs.getProcess(pid)).toBeUndefined()
  expect(directoryGroupMembers(directory, pgid).map((row) => row.pid)).not.toContain(pid)
  expect(f.lookup(pid)).toBeUndefined()
  expect(permit(attempt.child)).toBe(PermitState.PENDING)
  expect(attempt.adoptions).toEqual([])
  ready()
  expect(await result(f.main.lane, id)).toBe(pid)
  expect(wait()).toMatchObject({ pid: 0 })
  expect(f.procfs.listPids()).toContain(pid)
  expect(directoryGroupMembers(directory, pgid).map((row) => row.pid)).toContain(pid)
  expect(permit(attempt.child)).toBe(PermitState.GRANTED)
})

for (const retireFirst of [false, true]) {
  test(`a restored child's last CPU sample reaches waitid through ${retireFirst ? "retirement" : "confirmation"}`, async () => {
    const f = await continuationOwner(cleanup)
    const { ready, attempt, id } = await f.restoring()
    const { pid } = attempt.reservation
    const ticks = parkLaneUserTicks(attempt.child.parkLane)
    const lane = new OwnerRequestLane(attempt.child, f.doorbell)
    ready()
    expect(await result(f.main.lane, id)).toBe(pid)
    expect(f.procfs.getProcess(pid)?.userTicks).toBe(0)
    Atomics.store(ticks, 0, 7)
    expect(await result(lane, lane.publish(encodeOwnerReleaseStartStatus(pid)))).toBe(0)
    expect(f.procfs.getProcess(pid)?.userTicks).toBe(7)

    // The final report outruns the next scan. Whichever message arrives first must sample it.
    const child = f.lookup(pid)!
    claimOutcome(child.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
    const retire = () =>
      f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: attempt.child.key })
    Atomics.store(ticks, 0, 13)
    if (retireFirst) {
      retire()
      Atomics.store(ticks, 0, 21)
    }
    f.service.handle({
      type: OwnerControlType.CONFIRM_PROCESS,
      root: f.rootKey,
      id,
      slot: child.slot,
      pid,
    })
    expect(controlLoad(child.userTicks)).toBe(13)
    if (!retireFirst) retire()
    const wait = (options: number) =>
      waitIdDirectory(
        f.leader.directory,
        f.leader.pid,
        WaitIdType.P_PID,
        pid,
        options,
        () => 0,
        () => {},
      )
    expect(wait(WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT)?.pid).toBe(pid)
    expect(controlLoad(f.main.row.childTicks)).toBe(0)
    expect(wait(WaitIdOptions.WEXITED)?.pid).toBe(pid)
    expect(controlLoad(f.main.row.childTicks)).toBe(13)
    returnDirectoryProcess({ directory: f.leader.directory, slot: child.slot, pid })
    expect(f.procfs.cpuTicks(1)).toEqual([13])
  })
}

test("parallel: replay is refused and interleaved parents receive their own finish results", async () => {
  const f = await continuationOwner(cleanup)
  const other = f.another()
  const [one, two] = await Promise.all([f.stage(), f.stage(other)])
  const { lane } = f.main
  expect(await result(lane, reserve(lane))).toBe(-EAGAIN)
  expect(f.tickets).toHaveLength(2)
  expect(one.reservation.pid).not.toBe(two.reservation.pid)
  const first = finish(lane, one.reservation.id)
  const second = finish(other.lane, two.reservation.id)
  const [readyOne, readyTwo] = await Promise.all([one.ready, two.ready])
  readyTwo()
  expect(await result(other.lane, second)).toBe(two.reservation.pid)
  expect(lane.result(first)).toBeUndefined()
  readyOne()
  expect(await result(lane, first)).toBe(one.reservation.pid)
  expect(f.lookup(one.reservation.pid)?.parentPid).toBe(f.leader.pid)
  expect(f.lookup(two.reservation.pid)?.parentPid).toBe(other.transport.pid)
})

test("retirement joins an attempt left between reserve and finish, ignoring later callbacks", async () => {
  const f = await continuationOwner(cleanup)
  const attempt = await f.stage()
  const key = f.main.registration.key
  f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
  await eventually(
    () => f.pages.some((m) => m.type === OwnerPageType.IMAGE_SETTLED && m.key === key),
    true,
  )
  attempt.fail(new Error("too late"))
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  released(f, attempt)
})

test("a capture allocation failure uses finish and preserves its errno", async () => {
  const f = await continuationOwner(cleanup)
  const attempt = await f.stage()
  const { lane } = f.main
  expect(await result(lane, finish(lane, attempt.reservation.id, ENOMEM))).toBe(-ENOMEM)
  released(f, attempt)
  expect(f.deadlines).toHaveLength(0)
})

test("a retired sibling blocks admission until its physical stop witness", async () => {
  const f = await continuationOwner(cleanup)
  const { lane } = f.main
  const request = lane.publish(encodeOwnerThreadSpawn(0))
  await eventually(() => f.pages.some((m) => m.type === OwnerPageType.THREAD_LAUNCH), true)
  const message = f.pages.find((m) => m.type === OwnerPageType.THREAD_LAUNCH)!
  const key = 9
  f.service.handle({
    type: OwnerControlType.ADMIT_THREAD,
    mainImage: f.main.registration.key,
    ticket: message.payload.ticket,
    key,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    ...allocateOwnerRequestArea(),
  })
  f.service.handle({ type: OwnerControlType.THREAD_READY, key })
  expect(await result(lane, request)).toBeGreaterThan(0)
  f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
  expect(await result(lane, reserve(lane))).toBe(-ENOSYS)
  expect(f.tickets).toEqual([])
  f.service.handle({
    type: OwnerControlType.IMAGE_STOPPED,
    key,
    root: f.rootKey,
    logicalPid: f.leader.pid,
    pid: f.leader.pid,
    generation: f.leader.generation,
  })
  const attempt = await f.stage()
  expect(await result(lane, finish(lane, attempt.reservation.id, EAGAIN))).toBe(-EAGAIN)
  released(f, attempt)
})

test("a deliverable leader signal requests a restart before staging", async () => {
  const f = await continuationOwner(cleanup)
  const { lane, row } = f.main
  setSignalDisposition(row.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(row.signals, Signal.SIGUSR1)
  expect(await result(lane, reserve(lane))).toBe(-EINTR)
  expect(f.tickets).toEqual([])
})

test("an unproved page rollback pins the row and credit and kills the caller without a reply", async () => {
  const f = await continuationOwner(cleanup)
  const { id, attempt } = await f.restoring()
  f.hooks.rollback = async () => {
    throw new Error("unproved release")
  }
  attempt.fail(new Error("child failed"))
  await eventually(() => f.errors.length, 1)
  expect(f.errors[0]).toMatchObject({ message: "fork: abort cleanup failed" })
  expect(f.main.lane.result(id)).toBeUndefined()
  expect(readOutcome(f.main.row.signals.outcome)).toMatchObject({
    kind: ProcessExitKind.SIGNALED,
    code: Signal.SIGKILL,
  })
  expect(f.lookup(attempt.reservation.pid)).toBeUndefined()
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
})

async function withWriter(late = false) {
  const pipe = await pipeFixture(cleanup, { late, inheritReader: true })
  const body = {
    ...continuationBody,
    bindings: pipe.slots.map((fd, reference) => ({
      fd,
      reference,
      cloexec: pipe.parent.readSlot(fd)!.cloexec,
      rightsBase: fd === pipe.moved ? RIGHT_FD_READ : RIGHT_FD_WRITE,
      rightsInheriting: 0n,
    })),
    resources: pipe.slots.map((fd) => ({
      kind: ResourceKind.ENDPOINT,
      kernelFd: fd,
      slotIncarnation: pipe.parent.readSlot(fd)!.slotIncarnation,
    })),
  }
  const f = await continuationOwner(cleanup, { env: pipe.env, contextKey: PARENT, body })
  async function dropParent() {
    await pipe.parent.closeFd(pipe.write)
    await pipe.parent.closeFd(pipe.alias)
    await pipe.parentReleased
    expect(tryReadStream(pipe.reader)).toBe(-EAGAIN)
  }
  return { f, pipe, dropParent, body }
}

for (const late of [false, true]) {
  test(`${late ? "inflight-eof" : "abort-eof"}: unrelated wakes cannot expose errno before the last writer closes`, async () => {
    const { f, pipe, dropParent, body } = await withWriter(late)
    const { lane, registration } = f.main
    const reserveId = reserve(lane, body)
    await pipe.afterHold()
    const attempt = f.tickets[0]!
    if (!late) expect(await result(lane, reserveId)).toBe(0)
    const id = late ? reserveId : finish(lane, reserveId)
    if (!late) await attempt.ready
    const parentClosed = dropParent()
    attempt.fail(new Error("restore failed"))
    if (late) {
      expect(attempt.transport).toBeUndefined()
      expect(attempt.rollbacks).toHaveLength(1)
      pipe.proceed()
    }
    await parentClosed
    await pipe.retiring
    wakeParkWord(new Int32Array(registration.parkLane, 0, 1))
    f.signal(Signal.SIGCONT)
    expect(lane.result(id)).toBeUndefined()
    expect(tryReadStream(pipe.reader)).toBe(-EAGAIN)
    pipe.release()
    expect(await result(lane, id)).toBe(-EAGAIN)
    expect(tryReadStream(pipe.reader)).toBe(0)
    released(f, attempt)
  })
}

for (const kill of [false, true]) {
  test(`stopped-abort: release during stop, then ${kill ? "kill without continue" : "continue for errno"}`, async () => {
    const { f, pipe, dropParent } = await withWriter()
    const { attempt, id, ready } = await f.restoring()
    await dropParent()
    await f.stop()
    ready()
    if (kill) f.signal(Signal.SIGKILL)
    else attempt.fail(new Error("child stopped"))
    await pipe.retiring
    expect(permit(attempt.child)).toBe(PermitState.REVOKED)
    pipe.release()
    await eventually(() => tryReadStream(pipe.reader), 0)
    await eventually(() => readAdmission(f.leader.directory).reserved, 0n)
    expect(f.main.lane.result(id)).toBeUndefined()
    released(f, attempt)
    if (kill) {
      expect(readOutcome(f.main.row.signals.outcome)).toMatchObject({ code: Signal.SIGKILL })
      return
    }
    f.signal(Signal.SIGCONT)
    expect(await result(f.main.lane, id)).toBe(-EAGAIN)
  })
}

test("failed partial-stage writer cleanup is fatal and keeps its reservation as debt", async () => {
  const pipe = await pipeFixture(cleanup, { rejectRelease: true })
  const f = await continuationOwner(cleanup, { env: pipe.env, contextKey: PARENT })
  const { lane, row } = f.main
  const id = reserve(lane)
  await pipe.afterHold()
  await pipe.retiring
  expect(lane.result(id)).toBeUndefined()
  pipe.release()
  await eventually(() => f.errors.length, 1)
  const attempt = f.tickets[0]!
  expect(f.errors[0]).toMatchObject({ message: "fork: abort cleanup failed" })
  expect(readOutcome(row.signals.outcome)).toMatchObject({ code: Signal.SIGKILL })
  expect(lane.result(id)).toBeUndefined()
  expect(f.lookup(attempt.reservation.pid)).toBeUndefined()
  expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 1n })
  expect(pipe.retired).toEqual(pipe.acquired)
})

test("a failure at the publisher's last check unwinds the converted stamp and job increment", async () => {
  const f = await continuationOwner(cleanup)
  const { id, ready, attempt } = await f.restoring()
  const pending = controlLoad(f.main.row.jobPending)
  const { directory } = f.leader
  const observations: unknown[] = []
  f.hooks.onFailureCheck = () => {
    if (!readAdmission(directory).active) return
    observations.push({
      pending: controlLoad(f.main.row.jobPending),
      row: f.lookup(attempt.reservation.pid),
      procfs: f.procfs.getProcess(attempt.reservation.pid),
      permit: permit(attempt.child),
    })
    attempt.failed = true
  }
  ready()
  expect(await result(f.main.lane, id)).toBe(-EAGAIN)
  expect(observations).toEqual([
    { pending: pending + 1, row: undefined, procfs: undefined, permit: PermitState.PENDING },
  ])
  expect(controlLoad(f.main.row.jobPending)).toBe(pending)
  released(f, attempt)
})

test("the publisher's post-LIVE failure check keeps the PID and refuses the child permit", async () => {
  const f = await continuationOwner(cleanup)
  const { id, ready, attempt } = await f.restoring()
  const { pid } = attempt.reservation
  f.hooks.onFailureCheck = () => {
    if (f.lookup(pid)) attempt.failed = true
  }
  ready()
  expect(await result(f.main.lane, id)).toBe(pid)
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  expect(readOutcome(f.lookup(pid)!.signals.outcome)).toMatchObject({
    kind: ProcessExitKind.EXITED,
    code: 126,
  })
  expect(attempt.adoptions).toEqual([pid])
  expect(attempt.rollbacks).toEqual([])
})

test("a stale finish cannot consume the current attempt", async () => {
  const f = await continuationOwner(cleanup)
  const { lane } = f.main
  const entry = await f.stage()
  expect(await result(lane, finish(lane, entry.reservation.id + 1))).toBe(-EAGAIN)
  expect(f.deadlines).toEqual([])
  const id = finish(lane, entry.reservation.id)
  const ready = await entry.ready
  ready()
  expect(await result(lane, id)).toBe(entry.reservation.pid)
})

test("a filesystem loss revokes restore and holds the reply until kernel shutdown proves release", async () => {
  const f = await continuationOwner(cleanup)
  const { ready, attempt, id } = await f.restoring()
  f.service.handle({ type: OwnerControlType.VFS_OWNER_LOST })
  ready()
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  expect(f.main.lane.result(id)).toBeUndefined()
  expect(readAdmission(f.leader.directory).reserved).toBe(1n)
  await f.env.processTable.exitAll()
  f.service.handle({ type: OwnerControlType.KERNEL_STOPPED })
  expect(await result(f.main.lane, id)).toBe(-EAGAIN)
  released(f, attempt)
})

test("disposing during page preparation fences the late image before the root retires", async () => {
  const f = await continuationOwner(cleanup)
  const gate = Promise.withResolvers<void>()
  f.hooks.prepare = () => gate.promise
  const { registration, lane } = f.main
  const id = reserve(lane)
  await eventually(() => f.tickets[0]?.transport !== undefined, true)
  const attempt = f.tickets[0]!
  const root = attempt.reservation.root
  f.service.handle({ type: OwnerControlType.RELEASE_ROOT, key: root })
  f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: registration.key })
  expect(attempt.rollbacks).toHaveLength(1)
  expect(f.pages.some((msg) => msg.type === OwnerPageType.ROOT_RETIRED)).toBe(false)
  gate.resolve()
  await eventually(() => f.pages.some((msg) => msg.type === OwnerPageType.ROOT_RETIRED), true)
  expect(lane.result(id)).toBeUndefined()
  expect(permit(attempt.child)).toBe(PermitState.REVOKED)
  released(f, attempt)
})

test("a failed capture gap releases the child and keeps errno for the matching finish", async () => {
  const f = await continuationOwner(cleanup)
  const entry = await f.stage()
  entry.fail(new RangeError("copy allocation refused"))
  await eventually(() => readAdmission(f.leader.directory).reserved, 0n)
  released(f, entry)
  const { lane } = f.main
  expect(await result(lane, reserve(lane))).toBe(-EAGAIN)
  expect(await result(lane, finish(lane, entry.reservation.id))).toBe(-ENOMEM)
  expect(f.deadlines).toHaveLength(0)
})

test("an orphaned group's incomplete catchable stop cancels and retries commit", async () => {
  const f = await continuationOwner(cleanup)
  const parent = f.another()
  const { lane, row } = parent
  expect(await result(lane, lane.publish(encodeOwnerSetpgid(0, 0)))).toBe(0)
  const { ready, attempt, id } = await f.restoring(parent)
  f.signal(Signal.SIGTSTP, row.pid)
  expect(controlLoad(row.runState)).toBe(RunState.SLEEPING)
  ready()
  expect(lane.result(id)).toBeUndefined()
  f.signal(Signal.SIGKILL)
  expect(controlLoad(row.runState)).toBe(RunState.RUNNING)
  expect(await result(lane, id)).toBe(attempt.reservation.pid)
  expect(attempt.adoptions).toEqual([attempt.reservation.pid])
})

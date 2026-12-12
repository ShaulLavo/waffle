import { afterEach, describe, expect, test } from "bun:test"
import { controlCas, controlLoad } from "../core/control/cells.ts"
import { EINVAL, EIO, ENOSYS, ESRCH } from "../core/control/errno.ts"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.ts"
import { DescriptorTable } from "../core/descriptors.ts"
import { ProcessABI, type ProcessService } from "../proc/abi.ts"
import { markOwnerFaulted } from "../proc/control.ts"
import type { DirectoryHandle } from "../proc/directory.ts"
import { NO_THREAD } from "../proc/directory/admission.ts"
import {
  claimArbiterExecing,
  MAIN_THREAD_ID,
  releaseArbiterExecing,
  selectArbiterExit,
  THREAD_ID_LIMIT,
} from "../proc/directory/arbiter.ts"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.ts"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "../proc/owner/request-codec.ts"
import { encodeOwnerThreadIdOf, encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.ts"
import { OwnerThreads, ThreadImagePhase, type ThreadCaller } from "../proc/owner/threads.ts"
import { readOutcome } from "../proc/outcome.ts"
import { SignalClaim } from "../proc/signals.ts"
import { ProcessError } from "../proc/types.ts"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.ts"
import { mountOwnerRoot } from "./fixtures/owner-root.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { reserveOwnerChild } from "./owner-harness.ts"
import { TestVfs } from "./vfs-test-fs.ts"

const leader = () => createWorkerProcessTransport({ capacity: 4 })

/** libc's private lock value for the initial pthread, which it normalizes before calling. */
const LIBC_MAIN_SENTINEL = 0x3fffffff

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

function process(transport: WorkerProcessTransport = leader()) {
  const row = workerProcessState(transport)
  const handle: DirectoryHandle = {
    directory: transport.directory,
    slot: transport.slot,
    pid: transport.pid,
  }
  return { transport, row, handle, epoch: controlLoad(row.imageAdmission, 0) }
}
type Process = ReturnType<typeof process>

function sealExec(p: Process): void {
  expect(claimArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  expect(controlCas(p.row.imageAdmission, 0, p.epoch, -p.epoch)).toBe(p.epoch)
}

/** Install the sealed epoch's successor and release the seal: the successor's epoch. */
function installSuccessor(p: Process): number {
  const successor = p.epoch + 1
  expect(controlCas(p.row.imageAdmission, 0, -p.epoch, successor)).toBe(-p.epoch)
  expect(releaseArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  return successor
}

const parkLane = () => new SharedArrayBuffer(PARK_LANE_BYTES)
const permit = (lane: SharedArrayBuffer) => Atomics.load(new Int32Array(lane), ParkLaneWord.PERMIT)

/** An owner thread table with one process row, its main image and helpers for secondaries. */
function threadSet(p = process(), threads?: OwnerThreads, gate = { stopped: false }) {
  let nextTask = 100
  const table =
    threads ??
    new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => gate.stopped })
  const mainKey = p.handle.pid * 10
  const mainLane = parkLane()
  table.registerMain({ key: mainKey, handle: p.handle, generation: p.epoch, parkLane: mainLane })
  let nextKey = mainKey + 1
  const caller = (key = mainKey, generation = p.epoch, handle = p.handle): ThreadCaller => ({
    key,
    handle,
    generation,
  })
  /** Admit a secondary of the current epoch; its permit is decided by `settlePermits`. */
  const bind = () => {
    const lane = parkLane()
    const image = table.bindThread(table.reserveThread(p.handle, p.epoch), {
      key: nextKey++,
      parkLane: lane,
    })
    return { image, lane }
  }
  const admit = () => {
    const bound = bind()
    table.settlePermits(p.handle.pid)
    return bound
  }
  const lookup = (selector: number, from = caller()) => {
    try {
      return table.publicTaskId(from, selector)
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      return -error.errno
    }
  }
  return { p, table, gate, mainKey, mainLane, caller, bind, admit, lookup }
}

function threadIds(p: Process): number[] {
  const ids = p.row.threadIds
  return Array.from({ length: ids.length }, (_, index) => ids.load(index))
}

describe("OwnerThreads.publicTaskId", () => {
  test("a local selector resolves in the caller's set without changing it", () => {
    const set = threadSet()
    const { p, table } = set
    const child = set.admit()
    const nested = set.admit()
    expect([child.image.tid, nested.image.tid]).toEqual([2, 3])
    const before = {
      ids: threadIds(p),
      phases: [set.mainKey, child.image.key, nested.image.key].map(
        (key) => table.image(key)?.phase,
      ),
      permits: [set.mainLane, child.lane, nested.lane].map(permit),
    }
    for (const from of [set.caller(), set.caller(child.image.key), set.caller(nested.image.key)]) {
      expect(set.lookup(MAIN_THREAD_ID, from)).toBe(p.handle.pid)
      expect(set.lookup(2, from)).toBe(100)
      expect(set.lookup(3, from)).toBe(101)
    }
    expect({
      ids: threadIds(p),
      phases: [set.mainKey, child.image.key, nested.image.key].map(
        (key) => table.image(key)?.phase,
      ),
      permits: [set.mainLane, child.lane, nested.lane].map(permit),
    }).toEqual(before)
    // No reservation was taken: the next spawn still gets local 4 and the next task ID.
    expect(set.admit().image).toMatchObject({ tid: 4, task: { id: 102 } })
  })

  test("only a granted, published binding of the current epoch answers", () => {
    const set = threadSet()
    const { p, table, gate } = set
    // A reservation has no image yet.
    const reservation = table.reserveThread(p.handle, p.epoch)
    expect(set.lookup(reservation.tid)).toBe(-ESRCH)
    table.dropReservation(reservation)
    // A bound image waits for its grant while the job is stopped.
    gate.stopped = true
    const pending = set.bind()
    table.settlePermits(p.handle.pid)
    expect(table.image(pending.image.key)?.phase).toBe(ThreadImagePhase.STARTING)
    expect(set.lookup(pending.image.tid)).toBe(-ESRCH)
    gate.stopped = false
    table.settlePermits(p.handle.pid)
    expect(set.lookup(pending.image.tid)).toBe(pending.image.task!.id)
    // A later stop keeps the granted binding.
    gate.stopped = true
    expect(set.lookup(pending.image.tid)).toBe(pending.image.task!.id)
    expect(set.lookup(MAIN_THREAD_ID, set.caller(pending.image.key))).toBe(p.handle.pid)
    gate.stopped = false
    // Retirement ends the binding before the image's physical stop witness.
    table.retire(pending.image.key)
    expect(table.image(pending.image.key)).toBeDefined()
    expect(set.lookup(pending.image.tid)).toBe(-ESRCH)
    table.imageStopped(pending.image.key)
    expect(set.lookup(pending.image.tid)).toBe(-ESRCH)
    // A secondary whose published slot no longer holds its ID has no binding.
    const moved = set.admit()
    const { index, id } = moved.image.task!
    expect(p.row.threadIds.compareExchangeCommitted(index, id, NO_THREAD)).toBe(true)
    expect(set.lookup(moved.image.tid)).toBe(-ESRCH)
    expect(p.row.threadIds.compareExchangeCommitted(index, NO_THREAD, id)).toBe(true)
    expect(set.lookup(moved.image.tid)).toBe(id)
    expect(set.lookup(THREAD_ID_LIMIT - 1)).toBe(-ESRCH)
  })

  test("a revoked image and a stale or foreign caller get no answer", () => {
    const set = threadSet()
    const { p, table } = set
    const child = set.admit()
    const revoked = set.bind()
    Atomics.store(new Int32Array(revoked.lane), ParkLaneWord.PERMIT, PermitState.REVOKED)
    const other = threadSet(process(reserveOwnerChild(p.transport)), table)
    expect(set.lookup(revoked.image.tid)).toBe(-ESRCH)
    expect(set.lookup(2, set.caller(999))).toBe(-ESRCH)
    expect(set.lookup(2, set.caller(set.mainKey, p.epoch + 1))).toBe(-ESRCH)
    expect(set.lookup(2, set.caller(set.mainKey, p.epoch, other.p.handle))).toBe(-ESRCH)
    expect(
      set.lookup(2, set.caller(set.mainKey, p.epoch, { ...p.handle, slot: p.handle.slot + 1 })),
    ).toBe(-ESRCH)
    // A caller that is not granted or already retired has no live binding either.
    expect(set.lookup(MAIN_THREAD_ID, set.caller(revoked.image.key))).toBe(-ESRCH)
    table.retire(child.image.key)
    expect(set.lookup(MAIN_THREAD_ID, set.caller(child.image.key))).toBe(-ESRCH)
    expect(set.lookup(MAIN_THREAD_ID)).toBe(p.handle.pid)
  })

  test("local numbers repeat across rows and each caller resolves only its own", () => {
    const set = threadSet()
    const other = threadSet(process(reserveOwnerChild(set.p.transport)), set.table)
    const mine = set.admit()
    const theirs = other.admit()
    expect([mine.image.tid, theirs.image.tid]).toEqual([2, 2])
    expect(set.lookup(2)).toBe(mine.image.task!.id)
    expect(other.lookup(2)).toBe(theirs.image.task!.id)
    expect(mine.image.task!.id).not.toBe(theirs.image.task!.id)
    expect(set.lookup(MAIN_THREAD_ID)).toBe(set.p.handle.pid)
    expect(other.lookup(MAIN_THREAD_ID)).toBe(other.p.handle.pid)
    // A caller key never selects another row's set.
    expect(set.lookup(2, other.caller(set.mainKey))).toBe(-ESRCH)
  })

  test("an exec seal ends every binding and the successor restarts local numbers", () => {
    const set = threadSet()
    const { p, table } = set
    const child = set.admit()
    sealExec(p)
    expect(set.lookup(MAIN_THREAD_ID)).toBe(-ESRCH)
    expect(set.lookup(2, set.caller(child.image.key))).toBe(-ESRCH)
    const successor = installSuccessor(p)
    const key = set.mainKey + 50
    table.registerMain({ key, handle: p.handle, generation: successor, parkLane: parkLane() })
    const from = set.caller(key, successor)
    // The predecessor's images await their stop witnesses but never match.
    expect(table.image(child.image.key)).toBeDefined()
    expect(set.lookup(2, from)).toBe(-ESRCH)
    expect(set.lookup(MAIN_THREAD_ID, set.caller())).toBe(-ESRCH)
    expect(set.lookup(MAIN_THREAD_ID, from)).toBe(p.handle.pid)
    const fresh = table.bindThread(table.reserveThread(p.handle, successor), {
      key: key + 1,
      parkLane: parkLane(),
    })
    table.settlePermits(p.handle.pid)
    expect(fresh.tid).toBe(2)
    expect(set.lookup(2, from)).toBe(fresh.task!.id)
    expect(set.lookup(2, set.caller(child.image.key))).toBe(-ESRCH)
  })

  test("an exiting row answers nothing", () => {
    const set = threadSet()
    set.admit()
    expect(selectArbiterExit(set.p.row.signals.arbiter, 8).own).toBe(true)
    expect(set.lookup(MAIN_THREAD_ID)).toBe(-ESRCH)
    expect(set.lookup(2)).toBe(-ESRCH)
  })
})

describe("thread_id_of frames", () => {
  test("the scalar frame round-trips through the owner decoder", () => {
    for (const [selector, decoded] of [
      [MAIN_THREAD_ID, MAIN_THREAD_ID],
      [THREAD_ID_LIMIT - 1, THREAD_ID_LIMIT - 1],
      [-1, 0xffffffff],
    ]) {
      expect(decodeOwnerRequestFrame(encodeOwnerThreadIdOf(selector!))).toEqual({
        kind: OwnerRequestKind.THREAD_ID_OF,
        selector: decoded!,
      })
    }
    expect(OwnerRequestKind.THREAD_ID_OF).toBe(36)
    const frame = encodeOwnerThreadIdOf(2)
    expect(() => decodeOwnerRequestFrame(frame, frame.length - 1)).toThrow("malformed")
    expect(() => decodeOwnerRequestFrame(Uint8Array.of(...frame, 0))).toThrow("malformed")
    expect(() => decodeOwnerRequestFrame(Uint8Array.of(2, ...frame.slice(1)))).toThrow("malformed")
    expect(decodeOwnerRequestFrame(encodeOwnerThreadSpawn(7))).toEqual({
      kind: OwnerRequestKind.THREAD_SPAWN,
      startArg: 7,
    })
  })
})

const ROOT_KEY = 1
const LEADER_IMAGE = 1
const MAIN_IMAGE = 2
const THREAD_IMAGE = 10
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

/** A process owner with one child row whose main image has spawned and admitted a secondary. */
async function ownerWithThread() {
  const owner = mountOwnerRoot({ key: ROOT_KEY, contextKey: CALLER.contextKey }, cleanup)
  const { doorbell, leader, pages, service } = owner
  const register = (key: number, process: typeof leader) => owner.register(key, process, CALLER)
  register(LEADER_IMAGE, leader)
  const child = reserveOwnerChild(leader)
  const main = register(MAIN_IMAGE, child)
  const result = async (lane: OwnerRequestLane, id: number) => {
    await eventually(() => lane.result(id) !== undefined, true)
    return lane.result(id)
  }
  const spawn = main.publish(encodeOwnerThreadSpawn(0))
  await eventually(() => pages.some((m) => m.type === OwnerPageType.THREAD_LAUNCH), true)
  const launch = pages.find((m) => m.type === OwnerPageType.THREAD_LAUNCH)!
  const area = allocateOwnerRequestArea()
  const lane = parkLane()
  service.handle({
    type: OwnerControlType.ADMIT_THREAD,
    key: THREAD_IMAGE,
    mainImage: MAIN_IMAGE,
    ticket: launch.payload.ticket,
    lane: area.lane,
    body: area.body,
    parkLane: lane,
  })
  service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
  expect(await result(main, spawn)).toBe(2)
  const task = Atomics.load(new Int32Array(lane), ParkLaneWord.SECONDARY_TASK)
  return {
    service,
    leader,
    child,
    pages,
    main,
    thread: new OwnerRequestLane(area, doorbell),
    task,
    result,
  }
}

describe("the owner's thread_id_of request", () => {
  test("answers on the caller's lane with no attachment disposition or new identity", async () => {
    const f = await ownerWithThread()
    const identity = Array.from(new Int32Array(f.leader.identity))
    const pages = f.pages.length
    const ask = (lane: OwnerRequestLane, selector: number) =>
      f.result(lane, lane.publish(encodeOwnerThreadIdOf(selector)))
    expect(f.task).toBeGreaterThan(f.child.pid)
    for (const lane of [f.main, f.thread]) {
      expect(await ask(lane, MAIN_THREAD_ID)).toBe(f.child.pid)
      expect(await ask(lane, 2)).toBe(f.task)
      for (const selector of [0, -1, THREAD_ID_LIMIT, LIBC_MAIN_SENTINEL, -THREAD_ID_LIMIT])
        expect(await ask(lane, selector)).toBe(-EINVAL)
      expect(await ask(lane, 3)).toBe(-ESRCH)
      expect(await ask(lane, THREAD_ID_LIMIT - 1)).toBe(-ESRCH)
    }
    expect(f.pages.length).toBe(pages)
    expect(Array.from(new Int32Array(f.leader.identity))).toEqual(identity)
    // A retired target ends before its stop witness, and the answer posts no refusal.
    f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
    expect(await ask(f.main, 2)).toBe(-ESRCH)
    expect(await ask(f.main, MAIN_THREAD_ID)).toBe(f.child.pid)
    expect(f.pages.some((m) => m.type === OwnerPageType.REFUSED)).toBe(false)
  })

  test("the exec seal alone closes peer lookup before admission changes", async () => {
    const f = await ownerWithThread()
    const { row, epoch } = process(f.child)
    const lookup = () => f.result(f.main, f.main.publish(encodeOwnerThreadIdOf(2)))
    expect(await lookup()).toBe(f.task)
    // The owner can run between the exec claim and the separate admission update.
    expect(claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
    expect(controlLoad(row.imageAdmission, 0)).toBe(epoch)
    expect(readOutcome(row.signals.outcome)).toBeNull()
    expect(await lookup()).toBe(-ESRCH)
  })

  test("an undecodable frame keeps the attachment refusal", async () => {
    const f = await ownerWithThread()
    const frame = encodeOwnerThreadIdOf(2)
    for (const bad of [frame.slice(0, 5), Uint8Array.of(1, 37, 2, 0, 0, 0)]) {
      const id = f.main.publish(bad)
      expect(await f.result(f.main, id)).toBe(-EINVAL)
      expect(f.pages.some((m) => m.type === OwnerPageType.REFUSED && m.id === id)).toBe(true)
    }
  })
})

describe("the runtime_proc.thread_id_of import", () => {
  function abi(service: Partial<ProcessService>) {
    const p = process()
    const unused = (): never => {
      throw new Error("lookup touched guest memory")
    }
    return new ProcessABI({
      pid: p.transport.pid,
      processIdentity: { pid: p.transport.pid, parentPid: 0 },
      memory: unused,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      service: service as ProcessService,
      signals: p.row.signals,
    })
  }

  test("forwards one scalar, and a borrowed child or adapter without lookup gets ENOSYS", () => {
    const asked: number[] = []
    const lookups = abi({
      threadIdOf: (selector) => {
        asked.push(selector)
        return selector === 2 ? 1234 : -ESRCH
      },
    })
    const lookup = lookups.imports.thread_id_of!
    expect([lookup(2), lookup(5), lookup(0)]).toEqual([1234, -ESRCH, -ESRCH])
    expect(asked).toEqual([2, 5, 0])
    lookups.enterChildMode({ childPid: 77, parentLogicalPid: 1, exec: () => -ENOSYS })
    expect(lookup(2)).toBe(-ENOSYS)
    lookups.markLandingPending()
    expect(() => lookup(2)).toThrow(/pending fork landing/)
    lookups.exitChildMode()
    expect(lookup(2)).toBe(1234)
    expect(asked).toEqual([2, 5, 0, 2])
    expect(abi({}).imports.thread_id_of!(2)).toBe(-ENOSYS)
    expect(abi({ threadIdOf: () => -EINVAL }).imports.thread_id_of!(-1)).toBe(-EINVAL)
  })
})

describe("WorkerProcessClient.threadIdOf", () => {
  function client(options: { owner?: boolean; parkIfStopped?: () => void } = {}) {
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const area = allocateOwnerRequestArea()
    const fault = new SharedArrayBuffer(4)
    const park = new Int32Array(new SharedArrayBuffer(4))
    const descriptors = new DescriptorTable()
    cleanup.push(() => descriptors.dispose())
    const base = {
      transport,
      descriptors,
      codec: {} as never,
      postMessage() {},
      park,
      ...(options.parkIfStopped ? { parkIfStopped: options.parkIfStopped } : {}),
    }
    const processClient =
      options.owner === false
        ? new WorkerProcessClient(base)
        : new WorkerProcessClient({
            ...base,
            signalClaim: SignalClaim.MAIN,
            processOwner: {
              ...area,
              doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
              fault,
              attachments: { postMessage() {} },
            },
          })
    const owner = new OwnerLaneView(area)
    /** Answer the pending request as the owner would and wake the caller's park word. */
    const answer = (result: number) => {
      const copy = owner.claim()
      if (!copy || "errno" in copy) throw new Error("no request to answer")
      const frame = decodeOwnerRequestFrame(copy.body, copy.length)
      owner.complete(copy.id, result)
      Atomics.add(park, 0, 1)
      return { id: copy.id, frame }
    }
    /** Fault the owner and wake its waiters, as a lost owner does. */
    const lose = () => {
      markOwnerFaulted(fault)
      Atomics.add(park, 0, 1)
    }
    return { processClient, owner, answer, lose }
  }

  test("an image without a process owner cannot resolve peers", () => {
    expect(client({ owner: false }).processClient.threadIdOf(2)).toBe(-ENOSYS)
  })

  test("waits on its own ticket and honors a stop that arrives with the reply", () => {
    const events: string[] = []
    let answered: { id: number; frame: unknown } | undefined
    const f = client({
      parkIfStopped: () => {
        if (answered) {
          events.push("stop observed with the reply ready")
          return
        }
        events.push("stop while pending")
        answered = f.answer(4321)
      },
    })
    expect(f.processClient.threadIdOf(2)).toBe(4321)
    expect(answered!.frame).toEqual({ kind: OwnerRequestKind.THREAD_ID_OF, selector: 2 })
    expect(events).toEqual(["stop while pending", "stop observed with the reply ready"])
    expect(f.owner.claim()).toBeUndefined()
  })

  test("an unwind cancels the ticket and a lost owner is not a missing peer", () => {
    let hook = (): void => {
      throw new Error("unwind")
    }
    const f = client({ parkIfStopped: () => hook() })
    expect(() => f.processClient.threadIdOf(2)).toThrow("unwind")
    expect(f.owner.claim()).toBeUndefined()
    // The cancelled ticket left the lane idle: the next call publishes and completes.
    let answered = false
    hook = () => {
      if (answered) return
      answered = true
      f.answer(-ESRCH)
    }
    expect(f.processClient.threadIdOf(9)).toBe(-ESRCH)
    // The owner faults while the caller waits.
    hook = f.lose
    let caught: unknown
    try {
      f.processClient.threadIdOf(2)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProcessError)
    expect((caught as ProcessError).errno).toBe(EIO)
  })
})

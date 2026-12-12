import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { EAGAIN, EIO } from "../core/control/errno.js"
import { runContinuationReserve, runContinuationFinish } from "../proc/client-fork.js"
import { ParkLaneWord } from "../core/control/park-lane.js"
import { controlLoad, markOwnerFaulted } from "../proc/control.js"
import { RunState } from "../proc/directory/admission.js"
import { OWNER_MAX_REQUEST_ID, OwnerRequestLane, OwnerLaneView } from "../proc/owner/lane.js"
import {
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
  wakeParkWord,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { continuationBody, continuationOwner } from "./fixtures/continuation-owner.js"
import type { ParentInput } from "./fixtures/continuation-wait-worker.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

type Fixture = Awaited<ReturnType<typeof continuationOwner>>

function launch(f: Fixture) {
  const { registration, transport } = f.main
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const checks = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const workerData: ParentInput = {
    registration,
    transport,
    doorbell: f.doorbell,
    fault,
    checks,
    request: continuationBody,
  }
  const worker = new Worker(new URL("./fixtures/continuation-wait-worker.ts", import.meta.url), {
    workerData,
  })
  const park = new Int32Array(registration.parkLane, ParkLaneWord.PARK, 1)
  const loseOwner = () => {
    markOwnerFaulted(fault)
    wakeParkWord(park)
  }
  const replies: unknown[] = []
  const errors: unknown[] = []
  worker.on("message", (message) => replies.push(message))
  worker.once("error", (error) => errors.push(error))
  const exit = new Promise<number>((resolve) => worker.once("exit", resolve))
  cleanup.push(async () => {
    loseOwner()
    await worker.terminate()
    await exit
    expect(errors).toEqual([])
  })
  const recheck = async () => {
    const before = Atomics.load(checks, 0)
    wakeParkWord(park)
    await eventually(() => Atomics.load(checks, 0) > before, true)
    expect(replies).toEqual([])
  }
  const reply = async () => {
    await eventually(() => replies.length === 1 || errors.length > 0, true)
    expect(errors).toEqual([])
    return replies[0]
  }
  return { reply, recheck, loseOwner, replies }
}

// Seed an otherwise idle lane with the requested number of unused monotonic ids.
function remaining(f: Fixture, count: number) {
  const lane = new BigInt64Array(f.main.registration.lane, 0, 1)
  const idShift = 8n
  Atomics.store(lane, 0, BigInt(OWNER_MAX_REQUEST_ID - count) << idShift)
}

test("request-id-exhaustion: refuse the last id before exporting attachments", async () => {
  const f = await continuationOwner(cleanup)
  remaining(f, 1)
  const worker = launch(f)
  expect(await worker.reply()).toEqual({
    result: -EAGAIN,
    descriptions: 0,
    attachments: 0,
    dispatches: 1,
  })
  expect(f.tickets).toEqual([])
  expect(f.main.lane.nextId).toBe(OWNER_MAX_REQUEST_ID)
})

test("request-id-exhaustion: exactly two ids suffice through both supervised waits", async () => {
  const f = await continuationOwner(cleanup)
  remaining(f, 2)
  const gate = Promise.withResolvers<void>()
  f.hooks.prepare = () => gate.promise
  const worker = launch(f)
  cleanup.push(async () => gate.resolve())
  await eventually(() => f.tickets[0]?.transport !== undefined, true)
  const attempt = f.tickets[0]!
  expect(attempt.reservation).toMatchObject({ id: OWNER_MAX_REQUEST_ID - 1, attachment: true })
  await worker.recheck()
  f.signal(Signal.SIGSTOP)
  await eventually(() => controlLoad(f.main.row.runState), RunState.STOPPED)
  gate.resolve()
  await eventually(() => f.main.lane.result(attempt.reservation.id), 0)
  expect(f.deadlines).toEqual([])
  f.signal(Signal.SIGCONT)
  const ready = await attempt.ready
  await worker.recheck()
  f.signal(Signal.SIGSTOP)
  await eventually(() => controlLoad(f.main.row.runState), RunState.STOPPED)
  ready()
  expect(f.main.lane.result(OWNER_MAX_REQUEST_ID)).toBeUndefined()
  f.signal(Signal.SIGCONT)
  expect(await worker.reply()).toEqual({
    result: attempt.reservation.pid,
    descriptions: 1,
    attachments: 1,
    dispatches: 0,
  })
  expect(f.main.lane.result(OWNER_MAX_REQUEST_ID)).toBe(attempt.reservation.pid)
})

test("NOINTR re-describes the table after dispatch and suppresses dispatch on admission", async () => {
  const f = await continuationOwner(cleanup)
  const { signals } = f.main.row
  setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(signals, Signal.SIGUSR1)
  const worker = launch(f)
  await eventually(() => f.tickets.length, 1)
  const attempt = f.tickets[0]!
  const ready = await attempt.ready
  ready()
  expect(await worker.reply()).toEqual({
    result: attempt.reservation.pid,
    descriptions: 2,
    attachments: 2,
    dispatches: 1,
  })
})

for (const lost of [true, false]) {
  test(`a waiting parent observes ${lost ? "owner loss" : "death"} without waiting for READY`, async () => {
    const f = await continuationOwner(cleanup)
    const worker = launch(f)
    await eventually(() => f.tickets.length, 1)
    const attempt = f.tickets[0]!
    const ready = await attempt.ready
    if (lost) worker.loseOwner()
    else f.signal(Signal.SIGKILL)
    expect(await worker.reply()).toEqual({ fatal: lost ? EIO : ProcessErrno.SRCH })
    f.service.stop()
    ready()
    expect(attempt.adoptions).toEqual([])
  })
}

/** Supply DONE before publish returns, so even the first poll is a completed frame. */
class ImmediateLane extends OwnerRequestLane {
  beforeReply: () => void = () => {}

  private answer(id: number, value: number) {
    const owner = new OwnerLaneView(this.area)
    expect(owner.claim()?.id).toBe(id)
    this.beforeReply()
    owner.complete(id, value)
    return id
  }

  override publish(bytes: Uint8Array) {
    return this.answer(super.publish(bytes), 0)
  }

  override publishFixed(length: number, allowFinal?: boolean) {
    return this.answer(super.publishFixed(length, allowFinal), 23)
  }
}

function immediate(f: Fixture) {
  const { registration, transport, row } = f.main
  const lane = new ImmediateLane(registration, f.doorbell)
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const owner = { ...registration, doorbell: f.doorbell, fault, attachments: { postMessage() {} } }
  let stopped = false
  let dead = false
  const observed: string[] = []
  const ctx = {
    lane,
    owner,
    transport,
    wake: row.wake,
    admission: row.imageAdmission,
    park: new Int32Array(registration.parkLane, 0, 1),
    checkImage() {},
    postMessage() {},
    checkAlive() {
      if (dead) throw new ProcessError(ProcessErrno.SRCH, "retired caller")
    },
    parkIfStopped() {
      if (stopped) observed.push("park")
      stopped = false
    },
  }
  return {
    lane,
    observed,
    reserve: () => runContinuationReserve(ctx, () => ({ request: continuationBody })),
    finish: (id: number) => runContinuationFinish(ctx, id, 0),
    stop: () => {
      stopped = true
    },
    kill: () => {
      dead = true
    },
    lose: () => markOwnerFaulted(fault),
  }
}

test("an immediate reply observes stop and the next lane id belongs only to finish", async () => {
  const f = immediate(await continuationOwner(cleanup))
  f.lane.beforeReply = f.stop
  const reserveId = f.reserve()
  expect(f.observed).toEqual(["park"])
  expect(() => f.lane.publish(new Uint8Array())).toThrow(expect.objectContaining({ errno: EAGAIN }))
  expect(() => f.finish(reserveId + 1)).toThrow(
    expect.objectContaining({ errno: ProcessErrno.INVAL }),
  )
  expect(f.finish(reserveId)).toBe(23)
  expect(f.observed).toEqual(["park", "park"])
})

for (const duringFinish of [false, true]) {
  test(`immediate ${duringFinish ? "finish" : "reserve"} never outranks death or owner loss`, async () => {
    for (const lost of [false, true]) {
      const f = immediate(await continuationOwner(cleanup))
      const id = duringFinish ? f.reserve() : undefined
      f.lane.beforeReply = lost ? f.lose : f.kill
      const call = id === undefined ? f.reserve : () => f.finish(id)
      expect(call).toThrow(expect.objectContaining({ errno: lost ? EIO : ProcessErrno.SRCH }))
    }
  })
}

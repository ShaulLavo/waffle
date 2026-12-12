import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { waitAttachment } from "../browser/process-broker/threads/attachments.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import {
  NO_WAIT_GENERATION,
  PARK_LANE_BYTES,
  ParkLaneWord,
  nextWaitGeneration,
  parkLaneStopAck,
  parkLaneWaitCells,
  readWaitRegistration,
} from "../core/control/park-lane.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { claimOutcome, outcomeWord } from "../proc/outcome.js"
import { encodeJobStop, JOB_STOP_ACK_FUTEX } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import type {
  FrontEndWaitInput,
  FrontEndWaitReply,
} from "./fixtures/supervised-wait-front-end-worker.ts"
import { interruptWaitFixture } from "./fixtures/interrupt-wait-wasm.js"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

// T-I7: a supervised wait served by the process front-end takes part in stops without the guest.
setDefaultTimeout(testCap())

const STOP_TOKEN = 5
const ADDRESS = 8
const workers = new Set<Worker>()
const reports: unknown[] = []
/** Ends with its test, so no helper of a failed test keeps polling into the next one. */
let scope = new AbortController()

beforeEach(() => {
  scope = new AbortController()
})

afterEach(async () => {
  scope.abort()
  for (const worker of workers) await worker.terminate()
  workers.clear()
  expect(reports).toEqual([])
  reports.length = 0
})

interface Waiter {
  readonly worker: Worker
  readonly input: FrontEndWaitInput
  readonly reply: Promise<FrontEndWaitReply>
  readonly ack: Int32Array
  readonly cells: Int32Array
}

function startWaiter(width: 4 | 8, options: { window?: boolean; stopped?: boolean } = {}): Waiter {
  const input: FrontEndWaitInput = {
    bytes: rewriteInterrupts(interruptWaitFixture({ width }), {
      profile: InterruptProfile.Supervised,
      interval: 1,
    }),
    memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    jobStop: new SharedArrayBuffer(4),
    outcome: outcomeWord(),
    gate: new Int32Array(new SharedArrayBuffer(8)),
    address: ADDRESS,
    expected: width === 4 ? 0 : 0n,
    window: options.window ?? false,
  }
  if (options.stopped) publishStop(input)
  const worker = new Worker(
    new URL("./fixtures/supervised-wait-front-end-worker.ts", import.meta.url),
    {
      workerData: input,
    },
  )
  workers.add(worker)
  if (input.window) scope.signal.addEventListener("abort", () => releaseWindow(input))
  const reply = new Promise<FrontEndWaitReply>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("waiter reply deadline")), CHILD_LIMIT_MS)
    worker.once("message", (message: FrontEndWaitReply) => {
      clearTimeout(timer)
      resolve(message)
    })
    worker.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    worker.once("exit", () => clearTimeout(timer))
  })
  // The test may still be in a helper when the deadline passes; its own await reports the failure.
  reply.catch(() => {})
  return {
    worker,
    input,
    reply,
    ack: parkLaneStopAck(input.parkLane),
    cells: parkLaneWaitCells(input.parkLane),
  }
}

function publishStop(input: FrontEndWaitInput): void {
  Atomics.store(new Int32Array(input.jobStop), 0, encodeJobStop(Signal.SIGSTOP, STOP_TOKEN))
}

/** SIGCONT as the owner delivers it: clear the stop word, then bump and notify the park word. */
function publishContinue(input: FrontEndWaitInput): void {
  Atomics.store(new Int32Array(input.jobStop), 0, 0)
  const park = new Int32Array(input.parkLane, ParkLaneWord.PARK * 4, 1)
  Atomics.add(park, 0, 1)
  Atomics.notify(park, 0)
}

/** The first notify can precede native sleep. This memory has exactly one waiter. */
async function applicationWake(waiter: Waiter, width: 4 | 8): Promise<void> {
  const buffer = sharedBuffer(waiter.input.memory)
  const registered = readWaitRegistration(waiter.cells)
  if (!registered) throw new Error("the waiter is not sleeping")
  const notify =
    width === 4
      ? () => Atomics.notify(new Int32Array(buffer), ADDRESS / 4, Infinity)
      : () => Atomics.notify(new BigInt64Array(buffer), ADDRESS / 8, Infinity)
  let woken = 0
  await until(() => {
    woken += notify()
    return readWaitRegistration(waiter.cells)?.generation !== registered.generation
  }, "the woken waiter")
  expect(woken).toBe(1)
}

/** Revocation's waker over the image's shared memory, as the process broker attaches it. */
function revokeWaits(waiter: Waiter): void {
  const provider = waitAttachment(
    waiter.input.parkLane,
    () => sharedBuffer(waiter.input.memory),
    (error) => reports.push(error),
  )
  const thread = { tid: 1 }
  provider.attach(thread, { noMoreAccess() {} })
  waiter.worker.once("exit", () => provider.detach(thread, "stopped"))
  void provider.revoke(thread)
}

function sharedBuffer(memory: WebAssembly.Memory): SharedArrayBuffer {
  const buffer = memory.buffer
  if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("guest memory is not shared")
  return buffer
}

async function until(ready: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + CHILD_LIMIT_MS
  const signal = scope.signal
  while (!ready()) {
    signal.throwIfAborted()
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(1)
  }
}

async function enterWait(width: 4 | 8, options: { window?: boolean } = {}): Promise<Waiter> {
  const waiter = startWaiter(width, options)
  // The futex ack precedes the stop reread. Only the subsequent terminal check proves
  // that publishing STOP now cannot cancel entry into the native wait.
  await until(() => Atomics.load(waiter.input.gate, 0) === 1, "the check-to-sleep window")
  expect(Atomics.load(waiter.ack, 0)).toBe(JOB_STOP_ACK_FUTEX)
  expect(readWaitRegistration(waiter.cells)).toEqual({
    generation: nextWaitGeneration(NO_WAIT_GENERATION),
    address: ADDRESS,
    width,
  })
  return waiter
}

function releaseWindow(input: FrontEndWaitInput): void {
  Atomics.store(input.gate, 1, 1)
  Atomics.notify(input.gate, 1)
}

function memoryValue(waiter: Waiter, width: 4 | 8): number | bigint {
  const buffer = sharedBuffer(waiter.input.memory)
  return width === 4
    ? Atomics.load(new Int32Array(buffer), ADDRESS / 4)
    : Atomics.load(new BigInt64Array(buffer), ADDRESS / 8)
}

describe("T-I7: supervised waits on the process front-end", () => {
  for (const width of [4, 8] as const) {
    test(`wait${width * 8}: a stop in the check-to-sleep window is acknowledged, and its kill's waker wakes the sleeper`, async () => {
      const waiter = await enterWait(width, { window: true })
      publishStop(waiter.input)
      // The waiter runs no guest code: the stop quorum already counts its futex-parked ack.
      expect(Atomics.load(waiter.ack, 0)).toBe(JOB_STOP_ACK_FUTEX)
      claimOutcome(waiter.input.outcome, { kind: "signaled", code: Signal.SIGKILL })
      revokeWaits(waiter)
      // The terminal check already read "running": the waiter sleeps after the first notifies,
      // and only a later one wakes it.
      releaseWindow(waiter.input)
      expect(await waiter.reply).toEqual({ kind: "trapped", native: true, parks: 0 })
      expect(readWaitRegistration(waiter.cells)).toBeNull()
      expect(Atomics.load(waiter.ack, 0)).toBe(0)
      expect(memoryValue(waiter, width)).toBe(waiter.input.expected)
    })

    test(`wait${width * 8}: stop then continue with no application wake leaves the waiter asleep`, async () => {
      const waiter = await enterWait(width)
      const registered = readWaitRegistration(waiter.cells)
      publishStop(waiter.input)
      expect(Atomics.load(waiter.ack, 0)).toBe(JOB_STOP_ACK_FUTEX)
      publishContinue(waiter.input)
      // Neither the stop nor the continue woke it: the same registration is still published.
      expect(readWaitRegistration(waiter.cells)).toEqual(registered)
      await applicationWake(waiter, width)
      expect(await waiter.reply).toEqual({ kind: "returned", result: 0, parks: 0 })
      expect(Atomics.load(waiter.ack, 0)).toBe(0)
    })

    test(`wait${width * 8}: an application wake during a stop parks until continue, then returns as spurious`, async () => {
      const waiter = await enterWait(width)
      publishStop(waiter.input)
      await applicationWake(waiter, width)
      // Woken while stopped, the waiter parks on its park word and acknowledges the stop token.
      await until(() => Atomics.load(waiter.ack, 0) === STOP_TOKEN, "the parked waiter's ack")
      expect(readWaitRegistration(waiter.cells)).toBeNull()
      publishContinue(waiter.input)
      expect(await waiter.reply).toEqual({ kind: "returned", result: 0, parks: 1 })
      expect(Atomics.load(waiter.ack, 0)).toBe(0)
    })

    test(`wait${width * 8}: a stop published before the wait keeps the waiter awake and parked`, async () => {
      const waiter = startWaiter(width, { stopped: true })
      await until(() => Atomics.load(waiter.ack, 0) === STOP_TOKEN, "the parked waiter's ack")
      publishContinue(waiter.input)
      expect(await waiter.reply).toEqual({ kind: "returned", result: 0, parks: 1 })
      expect(memoryValue(waiter, width)).toBe(waiter.input.expected)
    })

    test(`wait${width * 8}: a kill published while the waiter is parked traps it when the stop ends`, async () => {
      const waiter = await enterWait(width)
      publishStop(waiter.input)
      await applicationWake(waiter, width)
      await until(() => Atomics.load(waiter.ack, 0) === STOP_TOKEN, "the parked waiter's ack")
      // The park returns on continue without reporting the kill; the wait itself must.
      claimOutcome(waiter.input.outcome, { kind: "signaled", code: Signal.SIGKILL })
      publishContinue(waiter.input)
      expect(await waiter.reply).toEqual({ kind: "trapped", native: true, parks: 1 })
    })

    test(`wait${width * 8}: a terminal stop of a waiting image traps the waiter without its cooperation`, async () => {
      const waiter = await enterWait(width)
      publishStop(waiter.input)
      claimOutcome(waiter.input.outcome, { kind: "signaled", code: Signal.SIGKILL })
      revokeWaits(waiter)
      expect(await waiter.reply).toEqual({ kind: "trapped", native: true, parks: 0 })
      expect(readWaitRegistration(waiter.cells)).toBeNull()
      expect(memoryValue(waiter, width)).toBe(waiter.input.expected)
    })
  }
})

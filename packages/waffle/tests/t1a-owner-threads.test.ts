import { afterEach, describe, expect, test } from "bun:test"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import { Worker } from "node:worker_threads"
import { controlCas, controlLoad } from "../core/control/cells.ts"
import { RuntimeSignalMode } from "../core/control/signal-restart.ts"
import { Wasi } from "../core/wasi.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.ts"
import { SharedMemoryLedger } from "../memory/reservations.ts"
import {
  ArbiterState,
  arbiterSelection,
  claimArbiterExecing,
  MAIN_THREAD_ID,
  readArbiter,
  releaseArbiterExecing,
  SELECTION_LIMIT,
  selectArbiterExit,
} from "../proc/directory/arbiter.ts"
import {
  claimOutcome,
  markStarted,
  OutcomeCell,
  outcomeWord,
  publishWaitStopEvent,
  readOutcome,
  selectOutcome,
  startStatus,
} from "../proc/outcome.ts"
import { captureProcRow } from "../proc/directory/procfs-rows.ts"
import type { DirectoryHandle } from "../proc/directory.ts"
import { OwnerThreadSpawns } from "../proc/owner/thread-spawns.ts"
import { OwnerThreads, ThreadImagePhase, type ThreadAdmission } from "../proc/owner/threads.ts"
import { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES } from "../proc/owner/lane.ts"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.ts"
import { selectRowExit } from "../browser/worker/process-bindings.ts"
import { reserveOwnerChild } from "./owner-harness.ts"
import { PipePublicationRegistry } from "../proc/pipe/registry.ts"
import {
  awaitStartPermit,
  PARK_LANE_BYTES,
  ParkLaneWord,
  PermitState,
  WAIT_REGISTRATION_WORDS,
} from "../core/control/park-lane.ts"
import { createLocalSignalTransport, JOB_STOP_ACK_FUTEX } from "../proc/signals.ts"
import { ProcessErrno, ProcessError, ProcessExitKind, Signal } from "../proc/types.ts"
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.ts"
import { defineProgramPackage, installPrograms } from "../programs/index.ts"
import { createRuntime } from "../runtime.ts"
import {
  AttachmentStep,
  DetachWitness,
  filesystemAttachment,
  notifySupervisedWait,
  ownerAttachment,
  parkAttachment,
  ThreadAttachmentEpoch,
  type ThreadAttachmentProvider,
} from "../browser/process-broker/threads/attachments.ts"
import { ThreadParkHold } from "../browser/process-broker/threads/park.ts"
import { createWorkerSignalView } from "../browser/worker/fork-controller.ts"
import { createManagedSignalBackend, createSignalHandlers } from "../proc/abi/signal-handlers.ts"
import { interruptWaitFixture } from "./fixtures/interrupt-wait-wasm.ts"
import type { WaitWorkerInput } from "./fixtures/interrupt-wait-worker.ts"
import { compileWat } from "./fixtures/preview1-runtime.ts"
import { TestVfs } from "./vfs-test-fs.ts"

const cleanup: (() => void | Promise<unknown>)[] = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

function process() {
  const transport = createWorkerProcessTransport({ capacity: 4 })
  const row = workerProcessState(transport)
  return {
    transport,
    row,
    handle: { directory: transport.directory, slot: transport.slot, pid: transport.pid },
    epoch: controlLoad(row.imageAdmission, 0),
  }
}

const KILLED = { kind: "signaled", code: Signal.SIGKILL } as const
/** An outcome value: `code << 3 | tag`, the payload an arbiter selection carries. */
const selected = (code: number, tag: number) => code * 8 + tag
type Process = ReturnType<typeof process>

/** A view of an outcome cell that runs `onCheck` at each validity check: after each load and CAS. */
class CheckedOutcome extends OutcomeCell {
  readonly #onCheck: () => void
  constructor(source: OutcomeCell, onCheck: () => void) {
    super(source.cells, source.pid, source.validity, source.diagnostic, source.arbiter)
    this.#onCheck = onCheck
  }
  override check(): void {
    super.check()
    this.#onCheck()
  }
}

/**
 * `row`'s outcome as `markStarted` sees it: `interleave` runs once, right after entry commits
 * STARTED, and `observe` gets the start status a parent reads at every check.
 */
function afterEntryCommits(
  row: Process["row"],
  interleave: () => void,
  observe: (status: number) => void = () => {},
): OutcomeCell {
  const outcome = row.signals.outcome as OutcomeCell
  let interleaved = false
  return new CheckedOutcome(outcome, () => {
    const status = startStatus(outcome)
    observe(status)
    if (interleaved || status !== 0) return
    interleaved = true
    interleave()
  })
}

function lane() {
  const buffer = new SharedArrayBuffer(PARK_LANE_BYTES)
  const words = new Int32Array(buffer)
  return {
    lane: buffer,
    permit: () => Atomics.load(words, ParkLaneWord.PERMIT),
    parks: () => Atomics.load(words, ParkLaneWord.PARK),
    /** The image's own job-stop acknowledgement, as its Worker writes it. */
    ack: (value: number) => Atomics.store(words, ParkLaneWord.STOP_ACK, value),
  }
}

/** Reserve a thread id and bind `admission` to it, as a spawn and its image's admission do. */
function admitThread(
  threads: OwnerThreads,
  handle: DirectoryHandle,
  epoch: number,
  admission: ThreadAdmission,
) {
  return threads.bindThread(threads.reserveThread(handle, epoch), admission)
}

function owner() {
  const gate = { stopped: false }
  let nextTask = 100
  return Object.assign(gate, {
    threads: new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => gate.stopped }),
  })
}

function sealExec(p: Process): void {
  expect(claimArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  expect(controlCas(p.row.imageAdmission, 0, p.epoch, -p.epoch)).toBe(p.epoch)
}

/** Seal `p`'s epoch for an exec and start its successor: the successor's epoch. */
function execToSuccessor(p: Process): number {
  sealExec(p)
  const successor = p.epoch + 1
  expect(controlCas(p.row.imageAdmission, 0, -p.epoch, successor)).toBe(-p.epoch)
  expect(releaseArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  return successor
}

function caught(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("expected a refusal")
}

async function until(ready: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(1)
  }
}

describe("process arbiter", () => {
  test("EXITING overrides EXECING, carries the first selection, and nothing overrides it", () => {
    const arbiter = process().row.signals.arbiter
    expect(readArbiter(arbiter)).toEqual({ kind: ArbiterState.RUNNING, tid: 0 })
    expect(claimArbiterExecing(arbiter, 3)).toBe(true)
    expect(readArbiter(arbiter)).toEqual({ kind: ArbiterState.EXECING, tid: 3 })
    expect(claimArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(false)
    expect(arbiterSelection(arbiter)).toBeUndefined()
    expect(selectArbiterExit(arbiter, selected(42, 1))).toEqual({
      selection: selected(42, 1),
      own: true,
    })
    expect(selectArbiterExit(arbiter, selected(9, 2))).toEqual({
      selection: selected(42, 1),
      own: false,
    })
    expect(releaseArbiterExecing(arbiter, 3)).toBe(false)
    expect(claimArbiterExecing(arbiter, 3)).toBe(false)
    expect(readArbiter(arbiter)).toEqual({ kind: ArbiterState.EXITING, tid: 0 })
    expect(arbiterSelection(arbiter)).toBe(selected(42, 1))
  })

  test("a released exec returns to RUNNING and thread ids stay below 2^29", () => {
    const arbiter = process().row.signals.arbiter
    expect(claimArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(true)
    expect(releaseArbiterExecing(arbiter, MAIN_THREAD_ID)).toBe(true)
    expect(readArbiter(arbiter).kind).toBe(ArbiterState.RUNNING)
    expect(() => claimArbiterExecing(arbiter, 0)).toThrow(RangeError)
    expect(() => claimArbiterExecing(arbiter, 2 ** 29)).toThrow(RangeError)
  })

  test("every terminal outcome claim moves the row's arbiter to EXITING first", () => {
    for (const result of [
      { kind: "exited", code: 3 },
      { kind: "signaled", code: 9 },
    ] as const) {
      const { row } = process()
      expect(claimArbiterExecing(row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
      claimOutcome(row.signals.outcome, result)
      expect(readArbiter(row.signals.arbiter).kind).toBe(ArbiterState.EXITING)
      expect(readOutcome(row.signals.outcome)).toMatchObject(result)
    }
  })

  test("the first selection owns the outcome: a later claimant publishes it, never its own", () => {
    const { row } = process()
    let claimed = 0
    expect(selectOutcome(row.signals.outcome, { kind: "exited", code: 42 })).toMatchObject({
      kind: "exited",
      code: 42,
    })
    expect(readOutcome(row.signals.outcome)).toBeNull()
    // A kill between the selection and its publication gets the selected exit back.
    const killer = claimOutcome(row.signals.outcome, KILLED, () => claimed++)
    expect(killer).toMatchObject({ kind: "exited", code: 42 })
    expect(claimed).toBe(0)
    expect(readOutcome(row.signals.outcome)).toMatchObject({ kind: "exited", code: 42 })
    expect(claimOutcome(row.signals.outcome, { kind: "exited", code: 42 })).toMatchObject({
      kind: "exited",
      code: 42,
    })
  })

  test("a result selected before executable entry publishes and refuses the entry", () => {
    const { row } = process()
    expect(selectOutcome(row.signals.outcome, KILLED)).toMatchObject(KILLED)
    expect(markStarted(row.signals.outcome)).toBe(false)
    expect(readOutcome(row.signals.outcome)).toMatchObject(KILLED)
  })

  test("entry that finds a result selected as it committed reads started, then the result", () => {
    const { row } = process()
    const statuses: number[] = []
    const word = afterEntryCommits(
      row,
      () => {
        // A SIGKILL claimant selects after entry looked for a selection and before it committed.
        expect(selectOutcome(row.signals.outcome, KILLED)).toMatchObject(KILLED)
      },
      (status) => statuses.push(status),
    )
    expect(markStarted(word)).toBe(false)
    expect(readOutcome(row.signals.outcome)).toMatchObject(KILLED)
    const started = statuses.indexOf(0)
    expect(started).toBeGreaterThanOrEqual(0)
    expect(statuses.slice(started)).not.toContain(-ProcessErrno.AGAIN)
    expect(startStatus(row.signals.outcome)).toBe(-ProcessErrno.CANCELED)
  })

  test("a start failure selected as entry committed stays one when a stop lands in the window", () => {
    const { row } = process()
    const enoent = { kind: ProcessExitKind.START_FAILED, code: 2 } as const
    const word = afterEntryCommits(row, () => {
      expect(selectOutcome(row.signals.outcome, enoent)).toMatchObject(enoent)
      // A job-control writer changes the live word before entry withdraws.
      expect(publishWaitStopEvent(row.signals.outcome, Signal.SIGTSTP)).toBe(true)
    })
    expect(markStarted(word)).toBe(false)
    expect(readOutcome(row.signals.outcome)).toMatchObject(enoent)
  })

  test("an exit code too wide for the selection keeps its value and its first-claim ownership", () => {
    const { row } = process()
    const wide = { kind: "exited", code: Number.MAX_SAFE_INTEGER } as const
    expect(claimOutcome(row.signals.outcome, wide)).toMatchObject(wide)
    // A later claimant gets the oversized selection's published value, not its own.
    expect(claimOutcome(row.signals.outcome, KILLED)).toMatchObject(wide)
    expect(selectOutcome(row.signals.outcome, { kind: "exited", code: 3 })).toMatchObject(wide)
    expect(markStarted(row.signals.outcome)).toBe(false)
    const other = process()
    const negative = { kind: "exited", code: -1 } as const
    expect(claimOutcome(other.row.signals.outcome, negative)).toMatchObject(negative)
  })

  test("an oversized selection whose claimant never publishes it ends as SIGKILL after a bound", () => {
    const { row } = process()
    // The selecting claimant's realm ended between its oversized selection (the top payload
    // value) and its publication.
    expect(selectArbiterExit(row.signals.arbiter, SELECTION_LIMIT - 1).own).toBe(true)
    expect(claimOutcome(row.signals.outcome, { kind: "exited", code: 3 })).toMatchObject(KILLED)
    expect(readOutcome(row.signals.outcome)).toMatchObject(KILLED)
  })

  test("T-I9: proc_exit selects its code before cleanup, and a kill in that window keeps it", async () => {
    const { row } = process()
    const fs = new TestVfs()
    cleanup.push(() => fs.close())
    const guest = await compileWat(
      "exit.wat",
      `(module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (memory (export "memory") 1)
        (func (export "_start") (call $exit (i32.const 7))))`,
    )
    const seen: { arbiter: number; preopen: boolean; killer: unknown }[] = []
    const select = selectRowExit(row)
    const wasi: Wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
      exiting(status) {
        select(status)
        seen.push({
          arbiter: readArbiter(row.signals.arbiter).kind,
          preopen: wasi.descriptors.get(3) !== undefined,
          // A page SIGKILL lands after the selection and before descriptors close.
          killer: claimOutcome(row.signals.outcome, KILLED),
        })
      },
    })
    const module = new WebAssembly.Module(guest)
    expect(wasi.descriptors.get(3)).toBeDefined()
    expect(wasi.launch(new WebAssembly.Instance(module, wasi.imports(module)))).toBe(7)
    expect(seen).toEqual([
      {
        arbiter: ArbiterState.EXITING,
        preopen: true,
        killer: expect.objectContaining({ kind: "exited", code: 7 }),
      },
    ])
    expect(wasi.descriptors.get(3)).toBeUndefined()
    expect(readOutcome(row.signals.outcome)).toMatchObject({ kind: "exited", code: 7 })
    // A sibling image racing this exit can no longer seal an exec.
    expect(claimArbiterExecing(row.signals.arbiter, 2)).toBe(false)
  })
})

describe("T-I2: owner-granted start permits", () => {
  test("the main image is granted in its registration turn and joins the stop quorum", () => {
    const p = process()
    const { threads } = owner()
    const l = lane()
    const parked = l.parks()
    const image = threads.registerMain({
      key: 10,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
    })
    expect(image.tid).toBe(MAIN_THREAD_ID)
    expect(l.permit()).toBe(PermitState.GRANTED)
    expect(l.parks()).not.toBe(parked)
    expect(threads.mainImage(p.handle.pid)?.key).toBe(10)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 5)).toBe(false)
    // The row's cell is not the image's acknowledgement.
    p.row.signals.jobStopAck!.store(0, 5)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 5)).toBe(false)
    l.ack(5)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 5)).toBe(true)
    l.ack(JOB_STOP_ACK_FUTEX)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 6)).toBe(true)
    expect(threads.quorumAcked(p.handle.pid, p.epoch + 1, 6)).toBeUndefined()
  })

  test("a job stop defers the grant until continue, and a pending image is outside the quorum", () => {
    const p = process()
    const state = owner()
    state.stopped = true
    const l = lane()
    state.threads.registerMain({
      key: 11,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
    })
    expect(l.permit()).toBe(PermitState.PENDING)
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 1)).toBe(true)
    state.threads.settleLogical(p.row.processIdentity.pid)
    expect(l.permit()).toBe(PermitState.PENDING)
    state.stopped = false
    state.threads.settleLogical(p.row.processIdentity.pid)
    expect(l.permit()).toBe(PermitState.GRANTED)
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 1)).toBe(false)
  })

  test("an exit while the image is parked on its permit is never followed by a grant", () => {
    const p = process()
    const state = owner()
    state.stopped = true
    const l = lane()
    state.threads.registerMain({
      key: 12,
      handle: p.handle,
      generation: p.epoch,
      parkLane: l.lane,
    })
    claimOutcome(p.row.signals.outcome, { kind: "signaled", code: 9 })
    state.threads.settlePermits(p.handle.pid)
    expect(l.permit()).toBe(PermitState.REVOKED)
    state.stopped = false
    state.threads.settleLogical(p.row.processIdentity.pid)
    expect(l.permit()).toBe(PermitState.REVOKED)
    expect(state.threads.image(12)?.phase).toBe(ThreadImagePhase.REVOKED)
  })

  test("an exec seal revokes a parked thread's permit and admission refuses later threads", () => {
    const p = process()
    const state = owner()
    state.threads.registerMain({
      key: 13,
      handle: p.handle,
      generation: p.epoch,
      parkLane: lane().lane,
    })
    state.stopped = true
    const sibling = lane()
    const thread = admitThread(state.threads, p.handle, p.epoch, {
      key: 14,
      parkLane: sibling.lane,
    })
    expect(thread.tid).toBe(MAIN_THREAD_ID + 1)
    state.threads.settlePermits(p.handle.pid)
    expect(sibling.permit()).toBe(PermitState.PENDING)
    sealExec(p)
    state.stopped = false
    state.threads.settlePermits(p.handle.pid)
    expect(sibling.permit()).toBe(PermitState.REVOKED)
    const refused = caught(() =>
      admitThread(state.threads, p.handle, p.epoch, { key: 15, parkLane: lane().lane }),
    )
    expect(refused).toBeInstanceOf(ProcessError)
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN)
  })

  test("tids count up and are never reused within an epoch, and the cap refuses with EAGAIN", () => {
    const p = process()
    const { threads } = owner()
    threads.registerMain({ key: 20, handle: p.handle, generation: p.epoch, parkLane: lane().lane })
    const admit = (key: number) =>
      admitThread(threads, p.handle, p.epoch, { key, parkLane: lane().lane })
    expect(admit(21).tid).toBe(2)
    threads.imageStopped(21)
    expect([admit(22).tid, admit(23).tid, admit(24).tid, admit(25).tid]).toEqual([3, 4, 5, 6])
    const refused = caught(() => admit(26))
    expect(refused).toBeInstanceOf(ProcessError)
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN)
  })

  test("a late ready from a retired image or an older epoch is ignored", () => {
    const p = process()
    const { threads } = owner()
    threads.registerMain({ key: 30, handle: p.handle, generation: p.epoch, parkLane: lane().lane })
    const sibling = lane()
    admitThread(threads, p.handle, p.epoch, { key: 31, parkLane: sibling.lane })
    threads.settlePermits(p.handle.pid)
    expect(sibling.permit()).toBe(PermitState.GRANTED)
    expect(threads.ready(31, p.epoch - 1)).toBeUndefined()
    expect(threads.ready(31, p.epoch)?.tid).toBe(2)
    // Retired but not yet stopped: no readiness, and still owed in the stop quorum.
    threads.retire(31)
    expect(threads.ready(31, p.epoch)).toBeUndefined()
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 8)).toBe(false)
    expect(threads.epochLive(p.handle.pid, p.epoch)).toBe(true)
    threads.imageStopped(31)
    expect(threads.ready(31, p.epoch)).toBeUndefined()
    expect(threads.ready(99, p.epoch)).toBeUndefined()
  })

  test("retirement drops every park-lane view and keeps only the quorum entry", () => {
    const p = process()
    const state = owner()
    state.stopped = true
    const pending = lane()
    const granted = lane()
    state.threads.registerMain({
      key: 32,
      handle: p.handle,
      generation: p.epoch,
      parkLane: granted.lane,
    })
    state.stopped = false
    state.threads.settlePermits(p.handle.pid)
    state.stopped = true
    admitThread(state.threads, p.handle, p.epoch, { key: 33, parkLane: pending.lane })
    for (const key of [32, 33]) state.threads.retire(key)
    expect(pending.permit()).toBe(PermitState.REVOKED)
    for (const key of [32, 33]) {
      const image = state.threads.image(key)!
      expect(image.retired).toBe(true)
      expect(image.permit).toBeUndefined()
      expect(image.park).toBeUndefined()
      expect(image.ack).toBeUndefined()
    }
    // The granted image owes its acknowledgement until its stop witness, since the owner no
    // longer reads its word; the refused one never counted.
    granted.ack(4)
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 4)).toBe(false)
    state.threads.imageStopped(32)
    expect(state.threads.quorumAcked(p.handle.pid, p.epoch, 4)).toBe(true)
  })

  test("a retired image's pending permit is refused and its exec successor becomes main", () => {
    const p = process()
    const state = owner()
    state.stopped = true
    const old = lane()
    state.threads.registerMain({
      key: 40,
      handle: p.handle,
      generation: p.epoch,
      parkLane: old.lane,
    })
    state.threads.retire(40)
    expect(old.permit()).toBe(PermitState.REVOKED)
    state.stopped = false
    sealExec(p)
    expect(controlCas(p.row.imageAdmission, 0, -p.epoch, p.epoch + 1)).toBe(-p.epoch)
    expect(releaseArbiterExecing(p.row.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
    const next = lane()
    state.threads.registerMain({
      key: 41,
      handle: p.handle,
      generation: p.epoch + 1,
      parkLane: next.lane,
    })
    expect(next.permit()).toBe(PermitState.GRANTED)
    expect(state.threads.mainImage(p.handle.pid)?.key).toBe(41)
  })

  test("a Worker parked on its permit runs only after a grant and never after a revoke", async () => {
    const register = (exiting: boolean) => (p: Process, parkLane: SharedArrayBuffer) => {
      if (exiting) claimOutcome(p.row.signals.outcome, KILLED)
      owner().threads.registerMain({ key: 50, handle: p.handle, generation: p.epoch, parkLane })
    }
    expect(await parkAndDecide(register(false))).toEqual({ granted: true, entered: 1 })
    expect(await parkAndDecide(register(true))).toEqual({ granted: false, entered: 0 })
    expect(
      awaitStartPermit(
        lane().lane,
        () => true,
        () => true,
      ),
    ).toBe(false)
  }, 20_000)

  // The owner's epoch check and its GRANTED store are two steps; the gate runs between them.
  for (const [label, seal] of [
    ["a page SIGKILL", (p: Process) => void claimOutcome(p.row.signals.outcome, KILLED)],
    ["an exec seal", sealExec],
  ] as const) {
    test(`${label} between the owner's check and its grant never starts guest code`, async () => {
      let written: number | undefined
      const decided = await parkAndDecide((p, parkLane) => {
        let sealed = false
        const threads = new OwnerThreads({
          allocateTaskId: () => 100,
          jobStopped: () => {
            if (!sealed) seal(p)
            sealed = true
            return false
          },
        })
        threads.registerMain({ key: 51, handle: p.handle, generation: p.epoch, parkLane })
        written = Atomics.load(new Int32Array(parkLane), ParkLaneWord.PERMIT)
      })
      // The owner checked before the seal, so its store happened; the Worker's own read refused.
      expect(written).toBe(PermitState.GRANTED)
      expect(decided).toEqual({ granted: false, entered: 0 })
    }, 20_000)
  }
})

/** The permit fixture Worker, parked on a fresh lane of a fresh process until `decide` runs. */
async function parkAndDecide(
  decide: (p: Process, parkLane: SharedArrayBuffer) => void,
): Promise<{ granted: boolean; entered: number }> {
  const p = process()
  const l = lane()
  const entered = new Int32Array(new SharedArrayBuffer(4))
  const guest = await compileWat(
    "entered.wat",
    `(module
      (import "env" "entered" (func $entered))
      (start $entered))`,
  )
  const transport: WorkerProcessTransport = p.transport
  const worker = new Worker(new URL("./fixtures/t1a-permit-worker.ts", import.meta.url), {
    workerData: { lane: l.lane, transport, guest, entered },
  })
  cleanup.push(() => worker.terminate())
  const granted = await new Promise<boolean>((resolve, reject) => {
    worker.once("error", reject)
    worker.on("message", (message: { kind: string; granted?: boolean }) => {
      if (message.kind === "parked") decide(p, l.lane)
      else resolve(message.granted!)
    })
  })
  return { granted, entered: Atomics.load(entered, 0) }
}

function waitInput(width: 4 | 8): WaitWorkerInput {
  return {
    bytes: rewriteInterrupts(interruptWaitFixture({ width }), {
      profile: "supervised-thread",
      interval: 1,
    }),
    memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
    registration: new Int32Array(new SharedArrayBuffer(WAIT_REGISTRATION_WORDS * 4)),
    outcome: outcomeWord(),
    gate: new Int32Array(new SharedArrayBuffer(8)),
    address: 8,
    expected: width === 4 ? 0 : 0n,
    timeout: -1n,
    entry: "run",
    race: "before-native",
  }
}

describe("owner-first thread admission", () => {
  test("a reservation takes a tid and counts against the cap before any image exists", () => {
    const p = process()
    const { threads } = owner()
    threads.registerMain({ key: 50, handle: p.handle, generation: p.epoch, parkLane: lane().lane })
    // The check alone reserves nothing.
    threads.threadAdmission(p.handle, p.epoch)
    const reservations = [2, 3, 4, 5].map(() => threads.reserveThread(p.handle, p.epoch))
    expect(reservations.map((reservation) => reservation.tid)).toEqual([2, 3, 4, 5])
    for (const refuse of [
      () => threads.threadAdmission(p.handle, p.epoch),
      () => threads.reserveThread(p.handle, p.epoch),
    ]) {
      const refused = caught(refuse)
      expect(refused).toBeInstanceOf(ProcessError)
      expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN)
    }
    // A dropped reservation frees its place but not its tid.
    threads.dropReservation(reservations[0]!)
    const bound = threads.bindThread(threads.reserveThread(p.handle, p.epoch), {
      key: 51,
      parkLane: lane().lane,
    })
    expect(bound.tid).toBe(6)
    expect(
      caught(() => threads.bindThread(reservations[0]!, { key: 52, parkLane: lane().lane })),
    ).toBeInstanceOf(ProcessError)
  })

  test("an exec seal between reservation and binding refuses the binding", () => {
    const p = process()
    const state = owner()
    state.threads.registerMain({
      key: 53,
      handle: p.handle,
      generation: p.epoch,
      parkLane: lane().lane,
    })
    const reservation = state.threads.reserveThread(p.handle, p.epoch)
    sealExec(p)
    // A later owner turn decides the permits after the seal; the binding still reads the seal.
    state.threads.settlePermits(p.handle.pid)
    const refused = caught(() =>
      state.threads.bindThread(reservation, { key: 54, parkLane: lane().lane }),
    )
    expect(refused).toBeInstanceOf(ProcessError)
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN)
    expect(state.threads.image(54)).toBeUndefined()
  })

  test("a binding in the seal's own turn, before permits are settled, is refused", () => {
    const p = process()
    const state = owner()
    state.threads.registerMain({
      key: 55,
      handle: p.handle,
      generation: p.epoch,
      parkLane: lane().lane,
    })
    const reservation = state.threads.reserveThread(p.handle, p.epoch)
    sealExec(p)
    // No owner turn has observed the seal yet: the binding itself reads the arbiter.
    const refused = caught(() =>
      state.threads.bindThread(reservation, { key: 56, parkLane: lane().lane }),
    )
    expect(refused).toBeInstanceOf(ProcessError)
    expect((refused as ProcessError).errno).toBe(ProcessErrno.AGAIN)
    expect(state.threads.image(56)).toBeUndefined()
  })

  test("exec removes predecessor task ids before its late stop reaches the successor", () => {
    const p = process()
    const { handle, epoch } = p
    const { threads } = owner()
    const image = (key: number) => ({ key, parkLane: lane().lane })
    const members = () => captureProcRow(handle.directory, handle.pid)?.tids
    threads.registerMain({ ...image(1), handle, generation: epoch })
    const old = threads.bindThread(threads.reserveThread(handle, epoch), image(2))
    expect(members()).toEqual([handle.pid, 100])
    const successor = execToSuccessor(p)
    threads.registerMain({ ...image(3), handle, generation: successor })
    expect(members()).toEqual([handle.pid])
    const fresh = threads.bindThread(threads.reserveThread(handle, successor), image(4))
    expect(fresh.tid).toBe(old.tid)
    threads.epochStopped(handle.pid, epoch)
    expect(members()).toEqual([handle.pid, 101])
  })

  // An exec's successor epoch restarts thread ids, so the predecessor's late bind or drop names
  // the same tid as the successor's reservation. A reservation is matched by identity, not tid.
  for (const late of ["bind", "drop"] as const) {
    test(`a predecessor's late ${late} leaves the exec successor's reservation bindable`, () => {
      const p = process()
      const { threads } = owner()
      threads.registerMain({
        key: 57,
        handle: p.handle,
        generation: p.epoch,
        parkLane: lane().lane,
      })
      const stale = threads.reserveThread(p.handle, p.epoch)
      const successor = execToSuccessor(p)
      threads.registerMain({
        key: 58,
        handle: p.handle,
        generation: successor,
        parkLane: lane().lane,
      })
      const fresh = threads.reserveThread(p.handle, successor)
      expect(fresh.tid).toBe(stale.tid)
      if (late === "bind")
        expect(
          caught(() => threads.bindThread(stale, { key: 59, parkLane: lane().lane })),
        ).toBeInstanceOf(ProcessError)
      else threads.dropReservation(stale)
      expect(threads.bindThread(fresh, { key: 60, parkLane: lane().lane }).tid).toBe(fresh.tid)
    })
  }

  test("grantPermit defers a bound image's grant through a job stop", () => {
    const p = process()
    const state = owner()
    state.threads.registerMain({
      key: 55,
      handle: p.handle,
      generation: p.epoch,
      parkLane: lane().lane,
    })
    const sibling = lane()
    state.stopped = true
    state.threads.bindThread(state.threads.reserveThread(p.handle, p.epoch), {
      key: 56,
      parkLane: sibling.lane,
    })
    state.threads.grantPermit(56)
    expect(sibling.permit()).toBe(PermitState.PENDING)
    state.stopped = false
    state.threads.grantPermit(56)
    expect(sibling.permit()).toBe(PermitState.GRANTED)
  })
})

describe("I8: one authenticated exec caller", () => {
  test("a granted secondary seals even before ready, revoking starts and unbound tickets", async () => {
    const p = process()
    const { handle, epoch } = p
    const { threads } = owner()
    const spawns = new OwnerThreadSpawns()
    const main = threads.registerMain({ key: 81, handle, generation: epoch, parkLane: lane().lane })
    const caller = { key: main.key, holder: main.key, handle, generation: epoch }
    const starting = spawns.begin(threads, caller, 1)
    spawns.bind(starting.payload.ticket, handle.pid, { key: 82, parkLane: lane().lane })
    const thread = threads.image(82)!
    threads.grantPermit(thread.key)
    const pending = lane()
    const unbound = spawns.begin(threads, caller, 2)
    const bound = spawns.begin(threads, caller, 3)
    spawns.bind(bound.payload.ticket, handle.pid, { key: 83, parkLane: pending.lane })
    expect(() => threads.sealExec(handle, 83, epoch)).toThrow(ProcessError)
    expect(() => threads.sealExec(handle, 81, epoch + 1)).toThrow(ProcessError)
    expect(() => threads.sealExec(handle, 84, epoch)).toThrow(ProcessError)
    expect(controlLoad(p.row.imageAdmission)).toBe(epoch)
    threads.sealExec(handle, thread.key, epoch)
    spawns.seal(threads, handle.pid, epoch)
    expect(readArbiter(p.row.signals.arbiter)).toEqual({
      kind: ArbiterState.EXECING,
      tid: thread.tid,
    })
    expect(controlLoad(p.row.imageAdmission)).toBe(-epoch)
    expect(pending.permit()).toBe(PermitState.REVOKED)
    expect(threads.epochLive(handle.pid, epoch)).toBe(true)
    expect(spawns.ready(thread.key)).toBe(false)
    expect(threads.ready(main.key, epoch)).toBeUndefined()
    for (const spawn of [starting, bound, unbound])
      expect(await spawn.result).toBe(-ProcessErrno.AGAIN)
    expect(() =>
      spawns.bind(unbound.payload.ticket, handle.pid, { key: 85, parkLane: lane().lane }),
    ).toThrow(ProcessError)
    expect(() => threads.reserveThread(handle, epoch)).toThrow(ProcessError)
    expect(() => threads.sealExec(handle, main.key, epoch)).toThrow(ProcessError)
    expect(claimOutcome(p.row.signals.outcome, KILLED)).toMatchObject(KILLED)
    expect(releaseArbiterExecing(p.row.signals.arbiter, thread.tid)).toBe(false)
  })
})

describe("T-I3: per-image stop acknowledgement", () => {
  test("every granted image acknowledges in its own word", () => {
    const p = process()
    const { threads } = owner()
    const main = lane()
    const sibling = lane()
    threads.registerMain({ key: 60, handle: p.handle, generation: p.epoch, parkLane: main.lane })
    admitThread(threads, p.handle, p.epoch, { key: 61, parkLane: sibling.lane })
    threads.settlePermits(p.handle.pid)
    expect(sibling.permit()).toBe(PermitState.GRANTED)
    main.ack(7)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 7)).toBe(false)
    sibling.ack(7)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 7)).toBe(true)
    // One image leaving its stop park clears only its own word.
    main.ack(0)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 7)).toBe(false)
    main.ack(JOB_STOP_ACK_FUTEX)
    expect(threads.quorumAcked(p.handle.pid, p.epoch, 7)).toBe(true)
  })
})

describe("T-I7: supervised wait wake", () => {
  for (const width of [4, 8] as const) {
    test(`a notify loop started in the check-to-sleep window wakes wait${width * 8} without writing guest memory`, async () => {
      const config = waitInput(width)
      const worker = new Worker(new URL("./fixtures/interrupt-wait-worker.ts", import.meta.url), {
        workerData: config,
      })
      cleanup.push(() => worker.terminate())
      const reply = new Promise<{ kind: string; result?: number }>((resolve, reject) => {
        worker.once("message", resolve)
        worker.once("error", reject)
      })
      // The guest published its registration and sits between its last check and the native wait.
      await until(() => Atomics.load(config.gate, 0) === 1, "the check-to-sleep window")
      let stopped = false
      const shared = config.memory.buffer
      if (!(shared instanceof SharedArrayBuffer)) throw new Error("guest memory is not shared")
      const loop = notifySupervisedWait(config.registration, shared, () => stopped)
      Atomics.store(config.gate, 1, 1)
      Atomics.notify(config.gate, 1)
      // Stop then continue: the waiter returns as a spurious wake; nothing wrote its value.
      expect(await reply).toEqual({ kind: "returned", result: 0, checks: 2 } as never)
      await loop
      stopped = true
      const words =
        width === 4
          ? Atomics.load(new Int32Array(config.memory.buffer), config.address / 4)
          : Atomics.load(new BigInt64Array(config.memory.buffer), config.address / 8)
      expect(words).toBe(config.expected)
    }, 20_000)
  }
})

interface FakeProvider {
  readonly provider: ThreadAttachmentProvider
  live: number
  attaches: number
  closes: number
  readonly detaches: DetachWitness[]
  witness?: () => void
}

function fakeProvider(
  name: string,
  options: { readonly refuse?: boolean; readonly settle?: Promise<void> } = {},
): FakeProvider {
  const fake: Omit<FakeProvider, "provider"> = { live: 0, attaches: 0, closes: 0, detaches: [] }
  const provider: ThreadAttachmentProvider = {
    name,
    attach: (_thread, witness) => {
      if (options.refuse) throw new Error(`${name} refused`)
      fake.live++
      fake.attaches++
      fake.witness = () => witness.noMoreAccess()
      return name
    },
    revoke: () => options.settle,
    detach: (_thread, witness) => {
      fake.live--
      fake.detaches.push(witness)
    },
    close: () => {
      fake.closes++
    },
  }
  return Object.assign(fake, { provider })
}

describe("thread attachment lifecycle", () => {
  test("I13: a refusal at each attach step leaks no lane, park, wait word or ticket", () => {
    const names = ["park", "wait", "socket", "fs", "owner"]
    for (let refuseAt = 0; refuseAt < names.length; refuseAt++) {
      const fakes = names.map((name, at) => fakeProvider(name, { refuse: at === refuseAt }))
      const reports: unknown[] = []
      const epoch = new ThreadAttachmentEpoch(
        1,
        fakes.map((fake) => fake.provider),
        (error) => reports.push(error),
      )
      expect(String(caught(() => epoch.attach({ tid: 2 })))).toContain(`${names[refuseAt]} refused`)
      for (const fake of fakes) expect(fake.live).toBe(0)
      for (const fake of fakes.slice(0, refuseAt))
        expect(fake.detaches).toEqual([DetachWitness.UNPOSTED])
      expect(reports).toEqual([])
    }
  })

  test("I13: the real park lane returns its reservation when a later attach step refuses", () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
    const baseline = reservations.snapshot().reservedBytes
    const hold = new ThreadParkHold(reservations, 7, false)
    expect(reservations.snapshot().reservedBytes).toBe(baseline + PARK_LANE_BYTES)
    let unbound = 0
    const epoch = new ThreadAttachmentEpoch(
      1,
      [parkAttachment(hold, () => () => unbound++), fakeProvider("fs", { refuse: true }).provider],
      () => {},
    )
    expect(() => epoch.attach({ tid: MAIN_THREAD_ID })).toThrow("fs refused")
    expect(unbound).toBe(1)
    expect(hold.isReleased).toBe(true)
    expect(reservations.snapshot().reservedBytes).toBe(baseline)
  })

  test("I13: an owner refusal after the filesystem attach releases the lane and the park", async () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
    const baseline = reservations.snapshot().reservedBytes
    const hold = new ThreadParkHold(reservations, 8, false)
    const lanes: boolean[] = []
    let portClosed = false
    // The kernel's park hold stands for the lane the connect claims; its revocation lets it go.
    let kernel: ReturnType<ThreadParkHold["vfsHold"]> | undefined
    const epoch = new ThreadAttachmentEpoch(
      1,
      [
        parkAttachment(hold, () => () => {}),
        filesystemAttachment(
          {
            connect: () => {
              kernel = hold.vfsHold()
              return {
                port: {
                  close: () => {
                    portClosed = true
                  },
                },
              } as never
            },
            revoke: async () => {
              await Bun.sleep(1)
              kernel?.release()
            },
            stopped: (proven) => lanes.push(proven),
          },
          (error) => {
            throw error
          },
        ),
        ownerAttachment({
          register: () => {
            throw new Error("owner refused")
          },
          retire: () => undefined,
          stopped() {},
        }),
      ],
      () => {},
    )
    expect(() => epoch.attach({ tid: MAIN_THREAD_ID })).toThrow("owner refused")
    expect(portClosed).toBe(true)
    // The lane record is released as unmapped: no Worker ever held it.
    expect(lanes).toEqual([true])
    // No later revocation reaches the detached attachment, so the detach itself revokes the
    // kernel's lane, which unpins the park.
    expect(hold.isReleased).toBe(false)
    await until(() => hold.isReleased, "the kernel lane release")
    expect(reservations.snapshot().reservedBytes).toBe(baseline)
  })

  test("T-I6: revoke waits for a delayed settlement, and a repeat rejoins it", async () => {
    const settled = Promise.withResolvers<void>()
    const slow = fakeProvider("graphics", { settle: settled.promise })
    const epoch = new ThreadAttachmentEpoch(1, [slow.provider], () => {})
    epoch.attach({ tid: 1 })
    let done = false
    const revoked = epoch.revoke({ tid: 1 })
    expect(epoch.revoke({ tid: 1 })).toBe(revoked)
    void revoked.then(() => {
      done = true
    })
    await Bun.sleep(5)
    expect(done).toBe(false)
    expect(epoch.step("graphics", 1)).toBe(AttachmentStep.REVOKED)
    settled.resolve()
    await revoked
    expect(done).toBe(true)
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    epoch.retire()
    expect(slow.closes).toBe(1)
  })

  test("T-I6: a provider's no-more-access witness while a CPU thread is live closes it exactly once", () => {
    const graphics = fakeProvider("graphics")
    const lanes = fakeProvider("fs")
    const epoch = new ThreadAttachmentEpoch(4, [lanes.provider, graphics.provider], () => {})
    epoch.attach({ tid: 1 })
    epoch.attach({ tid: 2 })
    graphics.witness!()
    graphics.witness!()
    expect(graphics.live).toBe(0)
    expect(graphics.detaches).toEqual([DetachWitness.PROVIDER, DetachWitness.PROVIDER])
    expect(graphics.closes).toBe(1)
    expect(lanes.live).toBe(2)
    expect(lanes.closes).toBe(0)
    epoch.detach({ tid: 2 }, DetachWitness.STOPPED)
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    epoch.retire()
    expect(graphics.closes).toBe(1)
    expect(lanes.closes).toBe(1)
    expect(lanes.live).toBe(0)
  })

  test("T-I6: close runs once on exit, after the epoch's last detach", () => {
    const provider = fakeProvider("graphics")
    const epoch = new ThreadAttachmentEpoch(2, [provider.provider], () => {})
    epoch.attach({ tid: 1 })
    epoch.attach({ tid: 2 })
    epoch.retire()
    expect(provider.closes).toBe(0)
    expect((caught(() => epoch.attach({ tid: 3 })) as ProcessError).errno).toBe(ProcessErrno.AGAIN)
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    expect(provider.closes).toBe(0)
    epoch.detach({ tid: 2 }, DetachWitness.STOPPED)
    expect(provider.closes).toBe(1)
    epoch.retire()
    expect(provider.closes).toBe(1)
    expect(provider.detaches).toEqual([DetachWitness.STOPPED, DetachWitness.STOPPED])
  })

  test("an unproven stop keeps the provider open as debt until its own witness", () => {
    const provider = fakeProvider("graphics")
    const epoch = new ThreadAttachmentEpoch(2, [provider.provider], () => {})
    epoch.attach({ tid: 1 })
    epoch.detach({ tid: 1 }, DetachWitness.UNPROVEN)
    epoch.retire()
    // Debt is no proof: neither a later stop report nor retirement closes the provider.
    epoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    epoch.retire()
    expect(epoch.step("graphics", 1)).toBe(AttachmentStep.UNPROVEN)
    expect(provider.closes).toBe(0)
    expect(provider.detaches).toEqual([DetachWitness.UNPROVEN])
    provider.witness!()
    expect(provider.closes).toBe(1)
    expect(provider.detaches).toEqual([DetachWitness.UNPROVEN])
  })

  test("a witnessed provider is withheld from every later attach of the epoch", () => {
    const graphics = fakeProvider("graphics")
    const lanes = fakeProvider("fs")
    const epoch = new ThreadAttachmentEpoch(5, [lanes.provider, graphics.provider], () => {})
    expect(epoch.attach({ tid: 1 })).toEqual({ fs: "fs", graphics: "graphics" })
    graphics.witness!()
    expect(graphics.closes).toBe(1)
    expect(epoch.attach({ tid: 2 })).toEqual({ fs: "fs", graphics: null })
    expect(graphics.attaches).toBe(1)
    expect(epoch.step("graphics", 2)).toBeUndefined()
    // Revoke and detach of the later thread never reach the closed provider.
    void epoch.revoke({ tid: 2 })
    epoch.detach({ tid: 2 }, DetachWitness.STOPPED)
    expect(graphics.detaches).toEqual([DetachWitness.PROVIDER])
    expect(graphics.closes).toBe(1)
  })

  test("a synchronous revoke refusal is rethrown and rejects the settlement after every provider was revoked", async () => {
    const revoked: string[] = []
    const provider = (name: string, refuse: boolean): ThreadAttachmentProvider => ({
      name,
      attach: () => name,
      revoke: () => {
        revoked.push(name)
        if (refuse) throw new Error(`${name} revoke failed`)
      },
      detach: () => {},
    })
    const epoch = new ThreadAttachmentEpoch(
      1,
      [provider("fs", true), provider("owner", false)],
      () => {},
    )
    epoch.attach({ tid: 1 })
    expect(() => epoch.revoke({ tid: 1 })).toThrow("fs revoke failed")
    expect(revoked).toEqual(["fs", "owner"])
    const settlement = epoch.revoke({ tid: 1 })
    expect(epoch.revoke({ tid: 1 })).toBe(settlement)
    await expect(settlement).rejects.toThrow("fs revoke failed")
  })
})

describe("owner retirement at the service boundary", () => {
  interface ServiceRoot {
    readonly threads: OwnerThreads
    readonly jobControl: { readonly logicalMembers: Map<number, Map<string, unknown>> }
  }
  const caller = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

  function ownerService() {
    const root = createWorkerProcessTransport({ capacity: 8 })
    const registry = new PipePublicationRegistry()
    registry.registerProcess(root.pid)
    const posted: OwnerPageMessage[] = []
    const onPosted: ((message: OwnerPageMessage) => void)[] = []
    const service = new ProcessOwnerService({
      postMessage(message: OwnerPageMessage) {
        posted.push(message)
        for (const hook of onPosted) hook(message)
      },
    })
    cleanup.push(() => service.stop())
    service.handle({ type: "doorbell", doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES) })
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      vfsAllocator: new SharedArrayBuffer(8),
    })
    const ownerRoot = (service as unknown as { roots: Map<number, ServiceRoot> }).roots.get(1)!
    const child = reserveOwnerChild(root)
    const row = workerProcessState(child)
    const epoch = controlLoad(row.imageAdmission, 0)
    const logicalPid = row.processIdentity.pid
    const register = (key: number) => {
      const area = allocateOwnerRequestArea()
      service.handle({
        type: OwnerControlType.IMAGE,
        key,
        root: 1,
        directory: child.directory,
        slot: child.slot,
        pid: child.pid,
        generation: epoch,
        contextKey: 1000 + key,
        caller,
        lane: area.lane,
        body: area.body,
        parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
      })
    }
    const stopped = (key: number) =>
      service.handle({
        type: OwnerControlType.IMAGE_STOPPED,
        root: 1,
        logicalPid,
        pid: child.pid,
        generation: epoch,
        key,
      })
    const member = () => ownerRoot.jobControl.logicalMembers.get(logicalPid)?.size ?? 0
    return { service, posted, onPosted, ownerRoot, child, row, epoch, register, stopped, member }
  }

  test("a retired image drops its park views before image-settled and stays owed until stopped", async () => {
    const o = ownerService()
    o.register(10)
    const { threads } = o.ownerRoot
    expect(threads.image(10)?.phase).toBe(ThreadImagePhase.GRANTED)
    expect(o.member()).toBe(1)
    let viewsAtSettle: unknown
    const recordViews = (message: OwnerPageMessage) => {
      if (message.type !== OwnerPageType.IMAGE_SETTLED) return
      const image = threads.image(10)
      viewsAtSettle = { permit: image?.permit, park: image?.park }
    }
    o.onPosted.push(recordViews)
    o.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: 10 })
    const settled = (message: OwnerPageMessage) => message.type === OwnerPageType.IMAGE_SETTLED
    await until(() => o.posted.some(settled), "image-settled")
    // The page may release the park on this message: the owner no longer maps it.
    expect(viewsAtSettle).toEqual({ permit: undefined, park: undefined })
    // image-stopped is delayed: the retired image reports no readiness but stays in the quorum.
    expect(threads.ready(10, o.epoch)).toBeUndefined()
    expect(threads.quorumAcked(o.child.pid, o.epoch, 3)).toBe(false)
    expect(o.member()).toBe(1)
    o.stopped(10)
    expect(threads.image(10)).toBeUndefined()
    expect(o.member()).toBe(0)
  })

  test("the logical member stays while a sibling image of its epoch owes a stop witness", () => {
    const o = ownerService()
    o.register(20)
    const { threads } = o.ownerRoot
    const handle = { directory: o.child.directory, slot: o.child.slot, pid: o.child.pid }
    admitThread(threads, handle, o.epoch, {
      key: 21,
      parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    })
    threads.settlePermits(o.child.pid)
    expect(threads.image(21)?.phase).toBe(ThreadImagePhase.GRANTED)
    o.stopped(20)
    expect(o.member()).toBe(1)
    expect(threads.quorumAcked(o.child.pid, o.epoch, 5)).toBe(false)
    o.stopped(21)
    expect(o.member()).toBe(0)
  })

  test("a page-held command channel is never a granted CPU image", () => {
    const o = ownerService()
    const area = allocateOwnerRequestArea()
    o.service.handle({
      type: OwnerControlType.IMAGE,
      key: 30,
      root: 1,
      directory: o.child.directory,
      slot: o.child.slot,
      pid: o.child.pid,
      generation: o.epoch,
      contextKey: 1030,
      caller,
      lane: area.lane,
      body: area.body,
      hostCommand: true,
    })
    expect(o.ownerRoot.threads.image(30)).toBeUndefined()
    expect(o.ownerRoot.threads.quorumAcked(o.child.pid, o.epoch, 1)).toBeUndefined()
  })
})

describe("ABORT signal mode", () => {
  function abortRuntime() {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
      },
    })
    cleanup.push(() => runtime.dispose())
    return runtime
  }

  const guest = (body: string) =>
    compileWat(
      "abort.wat",
      `(module
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
        (import "runtime_proc" "signal_mask" (func $mask (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
        (memory (export "memory") 1)
        (func (export "__waffle_signal_dispatch") (result i32)
          (drop (call $claim (i32.const 64)))
          (i32.const 1))
        (func (export "_start") ${body}))`,
    )

  async function run(wasm: Uint8Array<ArrayBuffer>) {
    const runtime = abortRuntime()
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "abort-mode",
        programs: [{ path: "/bin/abort", source: async () => wasm }],
      }),
    ])
    return (await runtime.spawn("/bin/abort", [], { deadlineMs: 10_000 }).result).exit
  }

  test("terminates by SIGABRT with a handler installed and SIGABRT blocked", async () => {
    const wasm = await guest(`
      (if (call $signal (i32.const ${Signal.SIGABRT}) (i32.const ${RuntimeSignalMode.HANDLE}))
        (then (call $exit (i32.const 2))))
      ;; Block SIGABRT: bit 5 of the 64-bit set at offset 32.
      (i64.store (i32.const 32) (i64.const 32))
      (if (call $mask (i32.const 0) (i32.const 32) (i32.const 0))
        (then (call $exit (i32.const 3))))
      (drop (call $signal (i32.const ${Signal.SIGABRT}) (i32.const ${RuntimeSignalMode.ABORT})))
      (call $exit (i32.const 4))`)
    expect(await run(wasm)).toMatchObject({ kind: "signaled", code: Signal.SIGABRT })
  }, 30_000)

  test("in a Phase 1 fork child, commits the simulated child's SIGABRT and returns the landing indicator", () => {
    const signals = createLocalSignalTransport()
    const signalView = createWorkerSignalView(signals)!
    const landed: number[] = []
    // The fork controller's hook: commit the child's exit and report a pending landing.
    signalView.onTerminalSignal = (signal) => {
      landed.push(signal)
      return 1
    }
    let checks = 0
    const unexpected = () => {
      throw new Error("a fork child's ABORT reached the physical process")
    }
    const backend = createManagedSignalBackend({
      service: {} as never,
      pid: 7,
      signalView,
      signals,
      inChildMode: () => true,
      hasPendingLanding: () => false,
      assertNotLanding() {},
      checkActive: () => {
        checks++
      },
      checkFatal() {},
      afterJobControlAction() {},
      notifyLocalWake() {},
      view: unexpected,
      runResult: (operation) => operation(),
      exitWasi: unexpected,
      exitSignal: unexpected,
    })
    const imports = createSignalHandlers(() => backend)
    expect(imports.signal(Signal.SIGABRT, RuntimeSignalMode.ABORT)).toBe(1)
    expect(landed).toEqual([Signal.SIGABRT])
    expect(checks).toBeGreaterThan(0)
    expect(readOutcome(signals.outcome)).toBeNull()
  })

  test("refuses any other signal with EINVAL and leaves the process running", async () => {
    const wasm = await guest(`
      (if (i32.eq
            (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.ABORT}))
            (i32.const -28))
        (then (call $exit (i32.const 0))))
      (call $exit (i32.const 1))`)
    expect(await run(wasm)).toMatchObject({ kind: "exited", code: 0 })
  }, 30_000)
})

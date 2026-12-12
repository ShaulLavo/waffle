import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { afterEach, describe, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { EFAULT, EINTR, EINVAL } from "../core/control/errno.js"
import { failures } from "../proc/start-errno.js"
import { DispatchFlags, RuntimeSignalFlags } from "../core/control/signal-restart.js"
import { ProcessABI } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import { controlLoad, controlStore, packedControl } from "../proc/control.js"
import {
  SigchldCode,
  SigchldFlags,
  packSigchldInfo,
  unpackSigchldInfo,
} from "../proc/directory/admission.js"
import {
  collectDirectoryJob,
  directoryState,
  findDirectoryProcess,
  reserveDirectorySpawn,
  returnDirectoryProcess,
} from "../proc/directory.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
} from "../proc/owner/lane.js"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "../proc/owner/request-codec.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  claimOutcome,
  markStarted,
  publishWaitContEvent,
  publishWaitStopEvent,
} from "../proc/outcome.js"
import { serveExecCommit, serveGuestKillPid } from "../proc/owner/signals.js"
import {
  MAX_UNRELEASED_START_RECEIPTS,
  notifyParentChildState,
  publishSigchld,
  readSpawnStartReceipt,
  releaseSpawnStartReceipt,
  reserveSpawnStartReceipt,
  serveChildConfirmed,
} from "../proc/owner/sigchld.js"
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js"
import {
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_SEALED,
  SignalDisposition,
  signalDisposition,
  signalMask,
  type SpawnSignalInit,
  SignalMaskHow,
  takeSignalWithInfo,
  SignalClaim,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { WorkerProcessClient } from "../proc/worker-client.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { TestVfs } from "./vfs-test-fs.js"

const RAW_SIGINFO_BYTES = 24
const WAITID_OUT_BYTES = 20
const SI_USER = 0

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
})

function spawnChildRow(
  env: ReturnType<typeof makeS2a2OwnerEnv>,
  options: {
    readonly observeStart?: boolean
    readonly pgid?: number
    readonly newJob?: boolean
  } = {},
) {
  const pid = env.identities.pid()
  const rootState = directoryState(env.image.handle)
  const job = options.newJob ? env.identities.job() : rootState.job
  const handle = reserveDirectorySpawn(
    env.image.handle,
    pid,
    job,
    env.root.pid,
    options.newJob ? undefined : rootState.jobSlot,
    Boolean(options.newJob),
    "independent",
    "process",
  )
  const state = directoryState(handle)
  if (options.pgid !== undefined) {
    controlStore(state.membership, 0, options.pgid)
  }
  if (options.observeStart) {
    reserveSpawnStartReceipt(env.image.root, env.root.pid, pid)
  }
  return { pid, job: rootState.job, handle, state }
}

function readWaitIdStruct(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, WAITID_OUT_BYTES)
  return {
    siPid: view.getInt32(0, true),
    siCode: view.getInt32(4, true),
    siStatus: view.getInt32(8, true),
    siUid: view.getInt32(12, true),
    siSigno: view.getInt32(16, true),
  }
}

function readRawSiginfo(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, RAW_SIGINFO_BYTES)
  return {
    siCode: view.getInt32(0, true),
    siPid: view.getInt32(4, true),
    siStatus: view.getInt32(8, true),
    siValLo: view.getUint32(12, true),
    siValHi: view.getUint32(16, true),
    siOverrun: view.getInt32(20, true),
  }
}

async function startSpinWaiter(directory: SharedArrayBuffer, parentPid: number, childPid: number) {
  const control = new SharedArrayBuffer(24)
  const words = new Int32Array(control)
  const worker = new Worker(
    new URL("./fixtures/s2a-auto-reap-spin-worker.ts", import.meta.url).href,
    { type: "module" },
  )
  cleanups.push(() => worker.terminate())
  const done = new Promise<{
    iterations: number
    sawChild: number
    sawEchild: number
    unexpectedErrno: number
  }>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = (event) => reject(event.error ?? new Error(event.message))
  })
  worker.postMessage({ directory, parentPid, childPid, control })
  while (Atomics.load(words, 0) === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  await new Promise((resolve) => setTimeout(resolve, 2))
  return { worker, done }
}

/** The filesystem context an exec stages for its successor. */
const SUCCESSOR_CONTEXT = 4242

describe("S2a: SIGCHLD, zero-window auto-reap, startup receipts, and canonical waitid", () => {
  test("zero-window auto-reap under SIG_IGN and SA_NOCLDWAIT: real concurrent spinning Worker waiter never observes child", async () => {
    for (const mode of ["SIG_IGN", "SA_NOCLDWAIT"] as const) {
      const env = makeS2a2OwnerEnv({ capacity: 16 })
      const dispMode =
        mode === "SIG_IGN"
          ? RuntimeSignalMode.IGNORE
          : RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDWAIT
      expect(serveGuestSignalDisposition(env.image, Signal.SIGCHLD, dispMode).result).toBe(0)

      for (let round = 0; round < 10; round++) {
        const child = spawnChildRow(env)
        markStarted(child.state.signals.outcome)
        const { worker, done } = await startSpinWaiter(env.root.directory, env.root.pid, child.pid)
        claimOutcome(child.state.signals.outcome, { kind: "exited", code: 7 })
        const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
        expect(confirmed.autoReaped).toBe(true)
        expect(confirmed.confirmed).toBe(true)

        const result = await done
        worker.terminate()
        expect(result.iterations).toBeGreaterThan(0)
        expect(result.sawChild).toBe(0)
        expect(result.sawEchild).toBe(1)
        expect(result.unexpectedErrno).toBe(0)
        expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined()
      }

      // Under SIG_IGN, zero SIGCHLD is published; under HANDLE | SA_NOCLDWAIT, SIGCHLD IS published.
      const parentState = directoryState(env.image.handle)
      const cell = controlLoad(parentState.signals.signalState, Signal.SIGCHLD)
      if (mode === "SIG_IGN") {
        expect((cell & SIGNAL_PENDING) !== 0).toBe(false)
      } else {
        expect((cell & SIGNAL_PENDING) !== 0).toBe(true)
        const taken = takeSignalWithInfo(
          parentState.signals.signalState,
          parentState.signals.interrupt,
          parentState.signals.sigchldInfo,
        )
        expect(taken.signal).toBe(Signal.SIGCHLD)
        expect(unpackSigchldInfo(taken.sigchldInfoWord)).toMatchObject({
          code: SigchldCode.CLD_EXITED,
          status: 7,
        })
      }
    }
  }, 30_000)

  test("ordinary reap populates observeStart receipt strictly before confirmed=1 under concurrent spinning Worker waiter", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    for (let round = 0; round < 10; round++) {
      const started = round % 2 === 0
      const child = spawnChildRow(env, { observeStart: true })
      if (started) markStarted(child.state.signals.outcome)
      const { worker, done } = await startSpinWaiter(env.root.directory, env.root.pid, child.pid)
      claimOutcome(
        child.state.signals.outcome,
        started ? { kind: "exited", code: 11 } : { kind: "signaled", code: Signal.SIGKILL },
      )
      returnDirectoryProcess(child.handle)
      const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
      expect(confirmed.autoReaped).toBe(false)
      expect(confirmed.confirmed).toBe(true)

      const result = await done
      worker.terminate()
      expect(result.iterations).toBeGreaterThan(0)
      expect(result.sawChild).toBe(1)
      expect(result.unexpectedErrno).toBe(0)
      expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined()
      expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(
        started ? 0 : -ProcessErrno.CANCELED,
      )
      expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0)
    }
    expect(env.image.root.spawnStartReceipts.size).toBe(0)
  }, 30_000)

  test("observeStart receipts retain started and cancelled outcomes across a burst of auto-reaps", () => {
    const env = makeS2a2OwnerEnv({ capacity: 32 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0)

    // Child A: started -> exited -> auto-reaped -> non-consuming start_status returns 0.
    const childA = spawnChildRow(env, { observeStart: true })
    markStarted(childA.state.signals.outcome)
    claimOutcome(childA.state.signals.outcome, { kind: "exited", code: 0 })
    returnDirectoryProcess(childA.handle)
    expect(serveChildConfirmed(env.image.root, childA.handle.slot, childA.pid).autoReaped).toBe(
      true,
    )
    expect(findDirectoryProcess(env.root, childA.pid)).toBeUndefined()

    // Child B: killed BEFORE started -> auto-reaped -> non-consuming start_status returns -ECANCELED.
    const childB = spawnChildRow(env, { observeStart: true })
    claimOutcome(childB.state.signals.outcome, { kind: "signaled", code: Signal.SIGKILL })
    returnDirectoryProcess(childB.handle)
    expect(serveChildConfirmed(env.image.root, childB.handle.slot, childB.pid).autoReaped).toBe(
      true,
    )
    expect(findDirectoryProcess(env.root, childB.pid)).toBeUndefined()

    // Burst pressure: 550 intervening auto-reaps (mix of non-observed and observed+released).
    for (let i = 0; i < 550; i++) {
      const burst = spawnChildRow(env, { observeStart: i % 2 === 0 })
      markStarted(burst.state.signals.outcome)
      claimOutcome(burst.state.signals.outcome, { kind: "exited", code: 0 })
      returnDirectoryProcess(burst.handle)
      expect(serveChildConfirmed(env.image.root, burst.handle.slot, burst.pid).autoReaped).toBe(
        true,
      )
      if (i % 2 === 0) {
        expect(readSpawnStartReceipt(env.image.root, env.root.pid, burst.pid)).toBe(0)
        expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, burst.pid)).toBe(0)
      }
    }

    // Both A and B receipts are still intact and non-consuming after 550 intervening auto-reaps!
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0)
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0)
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CANCELED,
    )
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CANCELED,
    )
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(0)
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(0)
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childA.pid)).toBe(
      -ProcessErrno.CHILD,
    )
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, childB.pid)).toBe(
      -ProcessErrno.CHILD,
    )
    expect(env.image.root.spawnStartReceipts.size).toBe(0)
  })

  // Cross the receipt limit with real child lifecycles. The bound catches hangs under CPU contention.
  test("observeStart receipts released before auto-reap stay absent beyond the parent limit", () => {
    const env = makeS2a2OwnerEnv({ capacity: 32 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0)
    for (let i = 0; i < MAX_UNRELEASED_START_RECEIPTS + 150; i++) {
      const child = spawnChildRow(env, { observeStart: true })
      markStarted(child.state.signals.outcome)
      // Caller observes live row and releases BEFORE auto-reap runs.
      expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0)
      claimOutcome(child.state.signals.outcome, { kind: "exited", code: 0 })
      returnDirectoryProcess(child.handle)
      expect(serveChildConfirmed(env.image.root, child.handle.slot, child.pid).autoReaped).toBe(
        true,
      )
      expect(env.image.root.spawnStartReceipts.size).toBe(0)
    }
  }, 30_000)

  test("observeStart receipts reject one over the parent limit until a slot is released", () => {
    const env = makeS2a2OwnerEnv({ capacity: 32 })
    for (let i = 1; i <= MAX_UNRELEASED_START_RECEIPTS; i++) {
      reserveSpawnStartReceipt(env.image.root, env.root.pid, 100_000 + i)
    }
    expect(() => reserveSpawnStartReceipt(env.image.root, env.root.pid, 200_000)).toThrow(
      expect.objectContaining({ errno: ProcessErrno.AGAIN }),
    )
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, 100_001)).toBe(0)
    reserveSpawnStartReceipt(env.image.root, env.root.pid, 200_000)
  })

  test("start-failed is never auto-reaped and emits no SIGCHLD under SIG_IGN or SA_NOCLDWAIT", () => {
    for (const mode of [
      RuntimeSignalMode.IGNORE,
      RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDWAIT,
    ]) {
      const env = makeS2a2OwnerEnv({ capacity: 8 })
      expect(serveGuestSignalDisposition(env.image, Signal.SIGCHLD, mode).result).toBe(0)
      const child = spawnChildRow(env, { observeStart: true })
      claimOutcome(child.state.signals.outcome, {
        kind: "start-failed",
        code: failures.ENOENT.code,
      })
      const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
      expect(confirmed.confirmed).toBe(true)
      expect(confirmed.autoReaped).toBe(false)

      // Row remains live with confirmed=1, zero SIGCHLD emitted, exact startup errno retained.
      const row = findDirectoryProcess(env.root, child.pid)
      expect(row).toBeDefined()
      expect(controlLoad(row!.confirmed, 0)).toBe(1)
      const parentState = directoryState(env.image.handle)
      expect(
        (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
      ).toBe(false)
      expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(
        failures.ENOENT.wasi,
      )

      // Cleanly reaped via waitid (maps ENOENT -> CLD_EXITED 127).
      const reaped = waitIdDirectory(
        env.root.directory,
        env.root.pid,
        WaitIdType.P_PID,
        child.pid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        () => env.root.pid,
        () => {},
      )
      expect(reaped).toEqual({
        pid: child.pid,
        code: SigchldCode.CLD_EXITED,
        status: 127,
        uid: 0,
        signo: Signal.SIGCHLD,
      })
    }
  })

  test.each([undefined, 1n << BigInt(Signal.SIGUSR1 - 1)])(
    "a member can spawn when waitid collects its confirmed leader during signal inheritance (mask %s)",
    (override) => {
      const env = makeS2a2OwnerEnv({ capacity: 5 })
      const leader = spawnChildRow(env, { newJob: true })
      const { job, jobSlot } = leader.state
      const member = reserveDirectorySpawn(
        leader.handle,
        env.identities.pid(),
        job,
        env.root.pid,
        jobSlot,
        false,
        "independent",
        "thread",
      )
      const image = { ...env.image, handle: leader.handle }
      const blocked = 1n << BigInt(Signal.SIGUSR2 - 1)
      serveGuestSignalMask(image, SignalMaskHow.BLOCK, blocked)
      serveGuestSignalDisposition(image, Signal.SIGINT, SignalDisposition.IGNORE)
      serveGuestSignalDisposition(image, Signal.SIGTERM, SignalDisposition.IGNORE)
      claimOutcome(leader.state.signals.outcome, { kind: "exited", code: 7 })
      returnDirectoryProcess(leader.handle)
      serveChildConfirmed(image.root, leader.handle.slot, leader.pid)
      expect(controlLoad(leader.state.jobConfirmed)).toBe(1)
      expect(controlLoad(leader.state.confirmed)).toBe(1)
      expect(controlLoad(leader.state.jobPending)).toBe(1)

      const spawn = (signalInit: SpawnSignalInit) =>
        directoryState(
          reserveDirectorySpawn(
            member,
            env.identities.pid(),
            job,
            env.root.pid,
            jobSlot,
            false,
            "independent",
            "process",
            undefined,
            { signalInit },
          ),
        )
      const unrelated = new ProcessError(ProcessErrno.SRCH, "unrelated lookup failed")
      const failingPolicy: SpawnSignalInit = {
        get inheritIgnored(): boolean {
          throw unrelated
        },
      }
      expect(() => spawn(failingPolicy)).toThrow(unrelated)
      expect(controlLoad(leader.state.jobPending)).toBe(1)

      const retained = spawn({
        inheritIgnored: true,
        signalDefault: 1n << BigInt(Signal.SIGTERM - 1),
      })
      expect(signalMask(retained.signals.signalState)).toBe(blocked)
      expect(signalDisposition(retained.signals.signalState, Signal.SIGINT)).toBe(
        SignalDisposition.IGNORE,
      )
      expect(signalDisposition(retained.signals.signalState, Signal.SIGTERM)).toBe(
        SignalDisposition.DEFAULT,
      )

      // The spawn has resolved the leader before it consults the inheritance policy.
      // The leader's parent can consume its exit from another guest at this point.
      const child = spawn({
        signalMask: override,
        get inheritIgnored() {
          const exit = waitIdDirectory(
            env.root.directory,
            env.root.pid,
            WaitIdType.P_PID,
            leader.pid,
            WaitIdOptions.WEXITED,
            () => 0,
            () => {},
          )
          expect(exit).toMatchObject({ pid: leader.pid, status: 7 })
          return true
        },
      })
      expect(findDirectoryProcess(env.root, leader.pid)).toBeUndefined()
      expect(child.parentPid).toBe(member.pid)
      expect(signalMask(child.signals.signalState)).toBe(override ?? 0n)
      expect(signalDisposition(child.signals.signalState, Signal.SIGINT)).toBe(
        SignalDisposition.DEFAULT,
      )
      expect(signalDisposition(child.signals.signalState, Signal.SIGTERM)).toBe(
        SignalDisposition.DEFAULT,
      )
      expect(controlLoad(child.jobPending)).toBe(3)

      // Reusing the leader's slot cannot resurrect any inherited state.
      const next = spawn({ inheritIgnored: true })
      expect(next.slot).toBe(leader.handle.slot)
      expect(signalMask(next.signals.signalState)).toBe(0n)
      expect(signalDisposition(next.signals.signalState, Signal.SIGINT)).toBe(
        SignalDisposition.DEFAULT,
      )
    },
  )

  test("a member's child inherits the leader's signal state and reports SIGCHLD to the leader", () => {
    const { image, identities } = makeS2a2OwnerEnv()
    const leader = directoryState(image.handle)
    const reserve = (parent: typeof image.handle, kind: "thread" | "process") =>
      reserveDirectorySpawn(
        parent,
        identities.pid(),
        identities.job(),
        parent.pid,
        undefined,
        false,
        "independent",
        kind,
        undefined,
        { signalInit: { inheritIgnored: true } },
      )
    const blocked = 1n << BigInt(Signal.SIGUSR2 - 1)
    serveGuestSignalMask(image, SignalMaskHow.BLOCK, blocked)
    serveGuestSignalDisposition(image, Signal.SIGINT, SignalDisposition.IGNORE)
    serveGuestSignalDisposition(image, Signal.SIGCHLD, SignalDisposition.HANDLE)
    const member = reserve(image.handle, "thread")
    const memberState = directoryState(member)
    expect(controlLoad(memberState.signals.signalState, Signal.SIGINT)).toBe(SIGNAL_SEALED)
    const child = directoryState(reserve(member, "process"))
    expect(signalMask(child.signals.signalState)).toBe(blocked)
    expect(signalDisposition(child.signals.signalState, Signal.SIGINT)).toBe(
      SignalDisposition.IGNORE,
    )
    claimOutcome(child.signals.outcome, { kind: "exited", code: 7 })
    expect(serveChildConfirmed(image.root, child.slot, child.pid).autoReaped).toBe(false)
    const { signalState, interrupt, sigchldInfo } = leader.signals
    const info = takeSignalWithInfo(signalState, interrupt, sigchldInfo)
    expect(info.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(info.sigchldInfoWord)).toEqual({
      pid: child.pid,
      code: SigchldCode.CLD_EXITED,
      status: 7,
    })
    expect(controlLoad(memberState.signals.signalState, Signal.SIGCHLD)).toBe(SIGNAL_SEALED)
    serveGuestSignalDisposition(image, Signal.SIGCHLD, SignalDisposition.IGNORE)
    const next = directoryState(reserve(member, "process"))
    claimOutcome(next.signals.outcome, { kind: "exited", code: 0 })
    expect(serveChildConfirmed(image.root, next.slot, next.pid).autoReaped).toBe(true)
  })

  test("single-writer SIGCHLD coalescing (plain kill vs child exit, two child exits), SA_NOCLDSTOP, pre-existing zombie preservation, disposition clear, and exec reset", () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    const parentState = directoryState(env.image.handle)
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0)

    // 1. Plain kill(SIGCHLD) sets SI_USER, then a racing child exit coalesces without overwriting!
    const c1 = spawnChildRow(env)
    markStarted(c1.state.signals.outcome)
    const killOut = serveGuestKillPid(env.image, env.root.pid, Signal.SIGCHLD)
    expect(killOut.pids).toEqual([env.root.pid])
    claimOutcome(c1.state.signals.outcome, { kind: "exited", code: 42 })
    serveChildConfirmed(env.image.root, c1.handle.slot, c1.pid)
    const taken1 = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(taken1.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(taken1.sigchldInfoWord)).toEqual({
      pid: env.root.pid,
      code: SI_USER,
      status: 0,
    })

    // 2. Two child exits before one dispatch: first child's CLD_EXITED is preserved, second coalesces.
    const c2 = spawnChildRow(env)
    const c3 = spawnChildRow(env)
    markStarted(c2.state.signals.outcome)
    markStarted(c3.state.signals.outcome)
    claimOutcome(c2.state.signals.outcome, { kind: "exited", code: 19 })
    serveChildConfirmed(env.image.root, c2.handle.slot, c2.pid)
    claimOutcome(c3.state.signals.outcome, { kind: "signaled", code: Signal.SIGTERM })
    serveChildConfirmed(env.image.root, c3.handle.slot, c3.pid)
    const taken2 = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(taken2.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(taken2.sigchldInfoWord)).toEqual({
      pid: c2.pid,
      code: SigchldCode.CLD_EXITED,
      status: 19,
    })

    // 3. Pre-existing zombies (c1, c2, c3) are NOT retroactively reaped when switching to SIG_IGN or SA_NOCLDWAIT!
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0)
    expect(findDirectoryProcess(env.root, c1.pid)).toBeDefined()
    expect(findDirectoryProcess(env.root, c2.pid)).toBeDefined()
    expect(findDirectoryProcess(env.root, c3.pid)).toBeDefined()

    // 4. SA_NOCLDSTOP suppresses stop/continue SIGCHLD while waitid still observes them.
    const c4 = spawnChildRow(env)
    markStarted(c4.state.signals.outcome)
    expect(
      serveGuestSignalDisposition(
        env.image,
        Signal.SIGCHLD,
        RuntimeSignalMode.HANDLE | RuntimeSignalFlags.NOCLDSTOP,
      ).result,
    ).toBe(0)
    publishWaitStopEvent(c4.state.signals.outcome, Signal.SIGSTOP)
    notifyParentChildState(env.image.root, c4.state, SigchldCode.CLD_STOPPED, Signal.SIGSTOP)
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false)
    // Without SA_NOCLDSTOP, CLD_CONTINUED emits SIGCHLD.
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0)
    publishWaitContEvent(c4.state.signals.outcome)
    notifyParentChildState(env.image.root, c4.state, SigchldCode.CLD_CONTINUED, Signal.SIGCONT)
    const takenCont = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(takenCont.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(takenCont.sigchldInfoWord)).toEqual({
      pid: c4.pid,
      code: SigchldCode.CLD_CONTINUED,
      status: Signal.SIGCONT,
    })

    // 5. Setting disposition to SIG_DFL while SIGCHLD is pending clears SIGNAL_PENDING and zeroes sigchldInfo.
    publishSigchld(env.image.root, parentState, {
      pid: c4.pid,
      code: SigchldCode.CLD_EXITED,
      status: 5,
    })
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(true)
    expect(Atomics.load(parentState.sigchldInfo, 0)).not.toBe(0n)
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.DEFAULT).result,
    ).toBe(0)
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false)
    expect(Atomics.load(parentState.sigchldInfo, 0)).toBe(0n)

    // 6. serveExecCommit resets SA_NOCLDSTOP/SA_NOCLDWAIT and drops spawnStartReceipts while preserving SIG_IGN.
    reserveSpawnStartReceipt(env.image.root, env.root.pid, 9999)
    expect(
      serveGuestSignalDisposition(
        env.image,
        Signal.SIGCHLD,
        RuntimeSignalMode.IGNORE | RuntimeSignalFlags.NOCLDSTOP | RuntimeSignalFlags.NOCLDWAIT,
      ).result,
    ).toBe(0)
    expect(controlLoad(parentState.sigchldFlags, 0)).toBe(
      SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT,
    )
    claimArbiterExecing(parentState.signals.arbiter, MAIN_THREAD_ID)
    controlStore(parentState.imageAdmission, 0, -env.image.generation)
    const execRes = serveExecCommit(
      env.image.root,
      env.image.handle.slot,
      env.root.pid,
      env.image.generation,
      SUCCESSOR_CONTEXT,
      false,
    )
    expect(execRes.ok).toBe(true)
    // The commit binds the successor's filesystem context to the row.
    expect(controlLoad(parentState.context, 0)).toBe(SUCCESSOR_CONTEXT)
    expect(controlLoad(parentState.imageAdmission)).toBe(env.image.generation + 1)
    expect(controlLoad(parentState.sigchldFlags, 0)).toBe(0)
    expect(signalDisposition(parentState.signals.signalState, Signal.SIGCHLD)).toBe(
      SignalDisposition.IGNORE,
    )
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, 9999)).toBe(-ProcessErrno.CHILD)

    // 7. Blocked SIG_IGN never queues SIGCHLD on child exit.
    const maskRes = serveGuestSignalMask(
      { ...env.image, generation: env.image.generation + 1 },
      SignalMaskHow.BLOCK,
      1n << BigInt(Signal.SIGCHLD - 1),
    )
    expect(maskRes.result).toBe(0)
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_BLOCKED) !== 0,
    ).toBe(true)
    const c5 = spawnChildRow(env)
    markStarted(c5.state.signals.outcome)
    claimOutcome(c5.state.signals.outcome, { kind: "exited", code: 3 })
    expect(serveChildConfirmed(env.image.root, c5.handle.slot, c5.pid).autoReaped).toBe(true)
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false)
  })

  test("runtime_proc.waitid matrix: P_ALL/P_PID/P_PGID, WNOWAIT peek, WNOHANG zeroed siginfo, invalid args/EFAULT non-consuming, SA_RESTART + memory.grow() and EINTR", () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    const parentState = directoryState(env.image.handle)
    const descriptors = new DescriptorTable()
    cleanups.push(() => descriptors.dispose())
    const client = new WorkerProcessClient({
      transport: env.root,
      descriptors,
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      postMessage() {},
    })

    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
    let waitHook: (() => void) | undefined
    let dispatchHook: (() => number) | undefined
    const dispatcher = new SignalDispatcher({
      signalView: () => ({
        physicalOutcome: parentState.signals.outcome,
        physicalInterrupt: parentState.signals.interrupt,
        signals: parentState.signals,
        spawnDiagnostic: "",
        localSignal: false,
      }),
      checkFatal: () => {},
      hasPendingLanding: () => false,
    })
    dispatcher.bind(() => dispatchHook?.() ?? DispatchFlags.NONE)
    const abi = new ProcessABI({
      processIdentity: parentState.processIdentity,
      memory,
      descriptors,
      fs: new TestVfs(),
      pid: env.root.pid,
      signals: parentState.signals,
      service: client,
      signalDispatcher: dispatcher,
      wait: () => {
        waitHook?.()
      },
    })

    // No children -> -ECHILD.
    expect(
      abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG, 64),
    ).toBe(-ProcessErrno.CHILD)

    // Invalid idtype / id / options -> -EINVAL.
    expect(abi.imports.waitid!(99, 0, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL)
    expect(abi.imports.waitid!(WaitIdType.P_PID, 0, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL)
    expect(abi.imports.waitid!(WaitIdType.P_PGID, -1, WaitIdOptions.WEXITED, 64)).toBe(-EINVAL)
    expect(abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WNOHANG, 64)).toBe(-EINVAL)
    expect(abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | 0x400, 64)).toBe(
      -EINVAL,
    )

    // Spawn two children in distinct process groups: c1 in caller's pgid, c2 in pgid 777.
    const c1 = spawnChildRow(env, { pgid: env.root.pid })
    const c2 = spawnChildRow(env, { pgid: 777 })
    markStarted(c1.state.signals.outcome)
    markStarted(c2.state.signals.outcome)

    // WNOHANG with running children -> returns 0 with all 20 bytes zeroed (never -EAGAIN!).
    new Uint8Array(memory.buffer, 64, WAITID_OUT_BYTES).fill(0xaa)
    expect(
      abi.imports.waitid!(WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: 0,
      siCode: 0,
      siStatus: 0,
      siUid: 0,
      siSigno: 0,
    })

    // WNOWAIT on WSTOPPED & WCONTINUED leaves events intact for consuming waitid.
    publishWaitStopEvent(c1.state.signals.outcome, Signal.SIGTSTP)
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        0,
        WaitIdOptions.WSTOPPED | WaitIdOptions.WNOWAIT | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c1.pid,
      siCode: SigchldCode.CLD_STOPPED,
      siStatus: Signal.SIGTSTP,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    })
    // Consuming waitid still observes the exact same WSTOPPED event.
    expect(
      abi.imports.waitid!(WaitIdType.P_PGID, 0, WaitIdOptions.WSTOPPED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64).siCode).toBe(SigchldCode.CLD_STOPPED)
    // Second consuming WSTOPPED returns 0 with siPid=0.
    expect(
      abi.imports.waitid!(WaitIdType.P_PGID, 0, WaitIdOptions.WSTOPPED | WaitIdOptions.WNOHANG, 64),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64).siPid).toBe(0)

    // P_PGID explicit pgid 777 selects only c2; EFAULT out_ptr does NOT consume c2's zombie!
    claimOutcome(c2.state.signals.outcome, { kind: "exited", code: 33 })
    serveChildConfirmed(env.image.root, c2.handle.slot, c2.pid)
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        memory.buffer.byteLength - 4,
      ),
    ).toBe(-EFAULT)
    // WNOWAIT peek on c2 succeeds and does not reap.
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c2.pid,
      siCode: SigchldCode.CLD_EXITED,
      siStatus: 33,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    })
    expect(findDirectoryProcess(env.root, c2.pid)).toBeDefined()
    // Consuming waitid reaps c2.
    expect(
      abi.imports.waitid!(
        WaitIdType.P_PGID,
        777,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        64,
      ),
    ).toBe(0)
    expect(readWaitIdStruct(memory, 64).siPid).toBe(c2.pid)
    expect(findDirectoryProcess(env.root, c2.pid)).toBeUndefined()

    // Blocking waitid interrupted by handled signal WITHOUT SA_RESTART -> -EINTR, c1 stays live.
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0)
    let claimedInfo: ReturnType<typeof readRawSiginfo> | undefined
    waitHook = () => {
      waitHook = undefined
      publishSigchld(env.image.root, parentState, {
        pid: 888,
        code: SI_USER,
        status: 0,
      })
    }
    dispatchHook = () => {
      const sig = abi.imports.claim_signal!(128)
      expect(sig).toBe(Signal.SIGCHLD)
      claimedInfo = readRawSiginfo(memory, 128)
      return DispatchFlags.RAN
    }
    expect(abi.imports.waitid!(WaitIdType.P_PID, c1.pid, WaitIdOptions.WEXITED, 64)).toBe(-EINTR)
    expect(claimedInfo).toEqual({
      siCode: SI_USER,
      siPid: 888,
      siStatus: 0,
      siValLo: 0,
      siValHi: 0,
      siOverrun: 0,
    })

    // Blocking waitid interrupted by SA_RESTART handler that calls memory.grow() -> restarts,
    // reacquires grown memory buffer, and writes c1's exact exit siginfo!
    let grewInHandler = false
    waitHook = () => {
      waitHook = () => {
        waitHook = undefined
        claimOutcome(c1.state.signals.outcome, { kind: "exited", code: 55 })
        serveChildConfirmed(env.image.root, c1.handle.slot, c1.pid)
      }
      publishSigchld(env.image.root, parentState, {
        pid: env.root.pid,
        code: SI_USER,
        status: 0,
      })
    }
    dispatchHook = () => {
      const sig = abi.imports.claim_signal!(128)
      if (sig <= 0) return DispatchFlags.NONE
      if (!grewInHandler) {
        grewInHandler = true
        memory.grow(1)
      }
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART
    }
    expect(abi.imports.waitid!(WaitIdType.P_PID, c1.pid, WaitIdOptions.WEXITED, 64)).toBe(0)
    expect(grewInHandler).toBe(true)
    expect(readWaitIdStruct(memory, 64)).toEqual({
      siPid: c1.pid,
      siCode: SigchldCode.CLD_EXITED,
      siStatus: 55,
      siUid: 0,
      siSigno: Signal.SIGCHLD,
    })
  })

  test("packSigchldInfo / unpackSigchldInfo preserves full 32-bit pid, 4-bit code, and 16-bit status without tearing", () => {
    const cases = [
      { pid: 1, code: SI_USER, status: 0 },
      { pid: 2147483647, code: SigchldCode.CLD_EXITED, status: 255 },
      { pid: 42, code: SigchldCode.CLD_KILLED, status: Signal.SIGKILL },
      { pid: 99999, code: SigchldCode.CLD_STOPPED, status: Signal.SIGTSTP },
      { pid: 100000, code: SigchldCode.CLD_CONTINUED, status: Signal.SIGCONT },
    ]
    for (const c of cases) {
      expect(unpackSigchldInfo(packSigchldInfo(c))).toEqual(c)
    }
  })

  test("owner-backed self-SIGCHLD routes through ProcessOwner in killAsync and overwrites stale CLD_EXITED info", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 8 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0)
    const parentState = directoryState(env.image.handle)
    // Simulate a previous CLD_EXITED delivery that was already consumed, leaving stale info word.
    const child = spawnChildRow(env)
    markStarted(child.state.signals.outcome)
    claimOutcome(child.state.signals.outcome, { kind: "exited", code: 53 })
    serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
    const first = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(first.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(first.sigchldInfoWord)).toEqual({
      pid: child.pid,
      code: SigchldCode.CLD_EXITED,
      status: 53,
    })

    const area = allocateOwnerRequestArea()
    const lane = new OwnerLaneView(area)
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
    const fault = new SharedArrayBuffer(4)
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: env.root,
      descriptors: new DescriptorTable(),
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      postMessage() {},
      processOwner: {
        lane: area.lane,
        body: area.body,
        doorbell,
        fault,
        attachments: { postMessage() {} },
      },
    })

    // Self-SIGCHLD via killAsync must publish a KILL_PID frame on the owner lane instead of direct delivery.
    const killDone = client.killAsync(env.root.pid, Signal.SIGCHLD)
    while (lane.pending() === undefined) await new Promise((resolve) => setTimeout(resolve, 1))
    const claimed = lane.claim()
    expect(claimed).toBeDefined()
    if (!claimed || "errno" in claimed) throw new Error("expected owner request body")
    const bytes =
      claimed.length !== undefined ? claimed.body.subarray(0, claimed.length) : claimed.body
    const frame = decodeOwnerRequestFrame(bytes)
    expect(frame).toEqual({
      kind: OwnerRequestKind.KILL_PID,
      pid: env.root.pid,
      signal: Signal.SIGCHLD,
    })
    if (frame.kind !== OwnerRequestKind.KILL_PID) throw new Error("expected KILL_PID frame")
    serveGuestKillPid(env.image, frame.pid, frame.signal)
    lane.complete(claimed.id, 0)
    await killDone

    const second = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(second.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(second.sigchldInfoWord)).toEqual({
      pid: env.root.pid,
      code: SI_USER,
      status: 0,
    })
  })

  test("job confirmation preserves SIGCHLD even when wait_job collects the row before confirmed=1", () => {
    const env = makeS2a2OwnerEnv({ capacity: 8 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result,
    ).toBe(0)
    const child = spawnChildRow(env, { newJob: true })
    markStarted(child.state.signals.outcome)
    claimOutcome(child.state.signals.outcome, { kind: "exited", code: 29 })

    // Simulate a racing wait_job that sees jobConfirmed=0 -> 1 and collects the row before confirmed CAS.
    controlStore(child.state.confirmed, 0, 1)
    const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
    expect(confirmed.confirmed).toBe(true)
    expect(confirmed.autoReaped).toBe(false)

    const parentState = directoryState(env.image.handle)
    const taken = takeSignalWithInfo(
      parentState.signals.signalState,
      parentState.signals.interrupt,
      parentState.signals.sigchldInfo,
    )
    expect(taken.signal).toBe(Signal.SIGCHLD)
    expect(unpackSigchldInfo(taken.sigchldInfoWord)).toEqual({
      pid: child.pid,
      code: SigchldCode.CLD_EXITED,
      status: 29,
    })

    // A second confirmation attempt must not emit a duplicate SIGCHLD.
    expect(serveChildConfirmed(env.image.root, child.handle.slot, child.pid).confirmed).toBe(false)
    expect(
      (controlLoad(parentState.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) !== 0,
    ).toBe(false)
    // Clean up child's own job slot as well (reaping the child row and confirming idempotency).
    returnDirectoryProcess(child.handle)
    collectDirectoryJob(env.root.directory, child.state.jobSlot, child.state.job)
    expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined()
  })

  function makeSupervisorWithRoot(env: ReturnType<typeof makeS2a2OwnerEnv>) {
    const supervisor = new ProcessSupervisor({
      registry: new ExecutableRegistry(),
      launch() {
        throw new Error("unused")
      },
    })
    cleanups.push(() => supervisor.dispose())
    const rootState = directoryState(env.root)
    supervisor.createRoot({
      pid: env.root.pid,
      observation: env.root,
      job: rootState.job,
      ...rootState.signals,
    })
    return { supervisor, rootState }
  }

  test("host supervisor waitid(P_PGID) reads authoritative directory membership for caller and children", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    const { supervisor, rootState } = makeSupervisorWithRoot(env)

    const c1 = spawnChildRow(env)
    const c2 = spawnChildRow(env)
    markStarted(c1.state.signals.outcome)
    markStarted(c2.state.signals.outcome)
    claimOutcome(c2.state.signals.outcome, { kind: "exited", code: 44 })
    // Move c2 into its own process group in the shared directory (c1 stays in parent's group).
    controlStore(c2.state.membership, 0, c2.pid)

    const rec1 = supervisor.admitPresetRecord(c1.handle)
    const rec2 = supervisor.admitPresetRecord(c2.handle)
    serveChildConfirmed(env.image.root, c2.handle.slot, c2.pid)
    supervisor.finalizePresetRecord(rec2.record, { kind: "exited", code: 44, status: 44 }, false)

    // Caller's group (id = 0) only matches c1 (still running), NOT c2!
    expect(
      supervisor.waitid(
        env.root.pid,
        WaitIdType.P_PGID,
        0,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
      ),
    ).toEqual({ pid: 0, code: 0, status: 0, uid: 0, signo: 0 })

    // Explicit c2's group reaps c2.
    expect(
      supervisor.waitid(
        env.root.pid,
        WaitIdType.P_PGID,
        c2.pid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
      ),
    ).toEqual({
      pid: c2.pid,
      code: SigchldCode.CLD_EXITED,
      status: 44,
      uid: 0,
      signo: Signal.SIGCHLD,
    })

    // Moving parent's own PGID makes P_PGID(0) stop matching c1 (still in old PGID) -> ECHILD.
    controlStore(rootState.membership, 0, 777)
    expect(() =>
      supervisor.waitid(
        env.root.pid,
        WaitIdType.P_PGID,
        0,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
      ),
    ).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
    // Move c1 to parent's new PGID 777 and settle it -> P_PGID(0) matches c1.
    controlStore(c1.state.membership, 0, 777)
    claimOutcome(c1.state.signals.outcome, { kind: "exited", code: 12 })
    serveChildConfirmed(env.image.root, c1.handle.slot, c1.pid)
    supervisor.finalizePresetRecord(rec1.record, { kind: "exited", code: 12, status: 12 }, false)
    expect(
      supervisor.waitid(
        env.root.pid,
        WaitIdType.P_PGID,
        0,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
      ),
    ).toEqual({
      pid: c1.pid,
      code: SigchldCode.CLD_EXITED,
      status: 12,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
  })

  test("preset-outcome admission hides auto-reap candidate during owner confirmation and never exposes it when auto-reaped", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0)
    const { supervisor } = makeSupervisorWithRoot(env)

    const confirmGate = Promise.withResolvers<{
      readonly pid: number
      readonly job: number
      readonly autoReaped: boolean
    }>()
    const confirmCalls: number[] = []
    const broker = new WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      confirmProcess(handle) {
        confirmCalls.push(handle.pid)
        return confirmGate.promise
      },
    })
    cleanups.push(() => broker.dispose())

    // 1. Preset outcome under SIG_IGN: invisible to host waitid(WNOWAIT) during confirmation
    // even when broker.pump() runs, and emits exactly one exit event once confirmation settles.
    const childExits: number[] = []
    supervisor.onChildExit((event) => {
      if (event.pid === child.pid) childExits.push(event.pid)
    })
    const child = spawnChildRow(env, { observeStart: true })
    markStarted(child.state.signals.outcome)
    claimOutcome(child.state.signals.outcome, { kind: "exited", code: 7 })
    const pendingPreset = broker.admitPresetOutcome(
      child.handle,
      { kind: "exited", code: 7, status: 7 },
      child.handle.stamp,
      () => {},
      () => true,
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(confirmCalls).toEqual([child.pid])
    // Pumping while owner confirmation is in flight must not retire or expose the preset child.
    broker.pump()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(childExits).toEqual([])
    expect(
      supervisor.waitid(
        env.root.pid,
        WaitIdType.P_ALL,
        0,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT,
      ),
    ).toBeNull()
    expect(supervisor.childExited(env.root.pid, child.pid)).toBe(false)

    const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
    expect(confirmed.autoReaped).toBe(true)
    confirmGate.resolve({ pid: confirmed.pid, job: confirmed.job, autoReaped: true })
    await pendingPreset

    expect(childExits).toEqual([child.pid])
    expect(supervisor.get(child.pid)).toBeUndefined()
    expect(() =>
      supervisor.waitid(env.root.pid, WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED),
    ).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0)
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0)

    // 2. Confirmed non-auto-reaped preset child in an open job: guest waitid reaps its shared row,
    // and broker.pump() removes the stale host record and binding without waiting for job collection.
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.DEFAULT).result,
    ).toBe(0)
    const openJobChild = spawnChildRow(env)
    markStarted(openJobChild.state.signals.outcome)
    claimOutcome(openJobChild.state.signals.outcome, { kind: "exited", code: 19 })
    const confirmOpen = Promise.withResolvers<{
      readonly pid: number
      readonly job: number
      readonly autoReaped: boolean
    }>()
    const broker2 = new WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      confirmProcess() {
        return confirmOpen.promise
      },
    })
    cleanups.push(() => broker2.dispose())
    const pendingOpen = broker2.admitPresetOutcome(
      openJobChild.handle,
      { kind: "exited", code: 19, status: 19 },
      openJobChild.handle.stamp,
      () => {},
      () => true,
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    const confirmedOpen = serveChildConfirmed(
      env.image.root,
      openJobChild.handle.slot,
      openJobChild.pid,
    )
    expect(confirmedOpen.autoReaped).toBe(false)
    confirmOpen.resolve({
      pid: confirmedOpen.pid,
      job: confirmedOpen.job,
      autoReaped: false,
    })
    await pendingOpen
    expect(supervisor.get(openJobChild.pid)).toBeDefined()
    expect(broker2.hasBinding(openJobChild.pid)).toBe(true)

    // Guest consumes only the child row via waitid while the shared root job stays open.
    expect(
      waitIdDirectory(
        env.root.directory,
        env.root.pid,
        WaitIdType.P_PID,
        openJobChild.pid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        () => env.root.pid,
        () => {},
      ),
    ).toEqual({
      pid: openJobChild.pid,
      code: SigchldCode.CLD_EXITED,
      status: 19,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
    broker2.pump()
    expect(supervisor.get(openJobChild.pid)).toBeUndefined()
    expect(broker2.hasBinding(openJobChild.pid)).toBe(false)
  })

  test("blocking host waitid uses bounded recheck for WSTOPPED/WCONTINUED and Infinity for WEXITED-only", () => {
    const env = makeS2a2OwnerEnv({ capacity: 8 })
    const { supervisor, rootState } = makeSupervisorWithRoot(env)
    const child = spawnChildRow(env)
    markStarted(child.state.signals.outcome)
    supervisor.admitPresetRecord(child.handle)

    const memory = new WebAssembly.Memory({ initial: 1 })
    const wake = new Int32Array(new SharedArrayBuffer(4))
    const timeouts: number[] = []
    let onWait: (() => void) | undefined
    const abi = new ProcessABI({
      processIdentity: rootState.processIdentity,
      memory,
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: env.root.pid,
      signals: rootState.signals,
      service: supervisor,
      wake,
      wait(ms) {
        timeouts.push(ms)
        onWait?.()
      },
    })

    // WSTOPPED uses bounded timeout (not Infinity) so stop published after parking is observed.
    onWait = () => {
      onWait = undefined
      publishWaitStopEvent(child.state.signals.outcome, Signal.SIGSTOP)
    }
    expect(abi.imports.waitid!(WaitIdType.P_PID, child.pid, WaitIdOptions.WSTOPPED, 64)).toBe(0)
    expect(timeouts).toEqual([10])
    expect(readWaitIdStruct(memory, 64)).toMatchObject({
      siPid: child.pid,
      siCode: SigchldCode.CLD_STOPPED,
      siStatus: Signal.SIGSTOP,
    })

    // WCONTINUED also uses bounded timeout.
    timeouts.length = 0
    onWait = () => {
      onWait = undefined
      publishWaitContEvent(child.state.signals.outcome)
    }
    expect(abi.imports.waitid!(WaitIdType.P_PID, child.pid, WaitIdOptions.WCONTINUED, 64)).toBe(0)
    expect(timeouts).toEqual([10])
    expect(readWaitIdStruct(memory, 64)).toMatchObject({
      siPid: child.pid,
      siCode: SigchldCode.CLD_CONTINUED,
      siStatus: Signal.SIGCONT,
    })

    // WEXITED-only keeps Infinity when registerWaitWake covers child exits.
    timeouts.length = 0
    onWait = () => {
      onWait = undefined
      claimOutcome(child.state.signals.outcome, { kind: "exited", code: 21 })
      serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
      supervisor.finalizePresetRecord(
        supervisor.get(child.pid)!,
        { kind: "exited", code: 21, status: 21 },
        false,
      )
    }
    expect(abi.imports.waitid!(WaitIdType.P_PID, child.pid, WaitIdOptions.WEXITED, 64)).toBe(0)
    expect(timeouts).toEqual([Infinity])
    expect(readWaitIdStruct(memory, 64)).toMatchObject({
      siPid: child.pid,
      siCode: SigchldCode.CLD_EXITED,
      siStatus: 21,
    })
  })

  test("jobOf recovers an auto-reaped child's owned job until waitJob collects its typed outcome", () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    expect(
      serveGuestSignalDisposition(env.image, Signal.SIGCHLD, RuntimeSignalMode.IGNORE).result,
    ).toBe(0)
    const { supervisor } = makeSupervisorWithRoot(env)
    const client = new WorkerProcessClient({
      transport: env.root,
      descriptors: new DescriptorTable(),
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      postMessage() {},
    })

    const child = spawnChildRow(env, { newJob: true })
    const expectedJob = child.state.job
    const admitted = supervisor.admitPresetRecord(child.handle)
    markStarted(child.state.signals.outcome)
    claimOutcome(child.state.signals.outcome, { kind: "exited", code: 37 })
    returnDirectoryProcess(child.handle)
    const confirmed = serveChildConfirmed(env.image.root, child.handle.slot, child.pid)
    expect(confirmed.autoReaped).toBe(true)
    supervisor.finalizePresetRecord(admitted.record, { kind: "exited", code: 37, status: 37 }, true)

    // Process row is already gone, yet jobOf still resolves the uncollected owned job.
    expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined()
    expect(supervisor.get(child.pid)).toBeUndefined()
    expect(client.jobOf(child.pid)).toBe(expectedJob)
    expect(supervisor.jobOf(child.pid)).toBe(expectedJob)

    // waitJob collects the job and returns the leader's exact typed outcome; afterwards jobOf -> SRCH.
    expect(client.waitJob(env.root.pid, expectedJob)).toEqual({
      kind: "exited",
      code: 37,
      status: 37,
    })
    expect(() => client.jobOf(child.pid)).toThrow(
      expect.objectContaining({ errno: ProcessErrno.SRCH }),
    )
  })

  test("rejected-spawn finalizer routes confirmation through ProcessOwner so observeStart receipt records terminal errno", async () => {
    const env = makeS2a2OwnerEnv({ capacity: 16 })
    const { supervisor } = makeSupervisorWithRoot(env)

    const confirmedPids: number[] = []
    const broker = new WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      confirmProcess(handle, retire) {
        confirmedPids.push(handle.pid)
        const res = serveChildConfirmed(env.image.root, handle.slot, handle.pid, retire)
        return Promise.resolve({ pid: res.pid, job: res.job, autoReaped: res.autoReaped })
      },
    })
    cleanups.push(() => broker.dispose())
    broker.adoptRoot(env.root)

    const child = spawnChildRow(env, { observeStart: true })
    const lifetime = new SharedArrayBuffer(16)
    const lifetimeWords = new BigInt64Array(lifetime)
    lifetimeWords[0] = new BigInt64Array(env.root.lifetime)[0]!
    lifetimeWords[1] = packedControl(child.pid, 1)
    const childTransport = {
      ...child.handle,
      generation: 1,
      identity: env.root.identity,
      lifetime,
      cwd: "/",
      args: ["/bin/missing"],
      env: [],
      bindings: [],
      resources: [],
    }
    let rolledBack = false
    await expect(
      broker.admitSpawned(
        childTransport,
        {
          executable: "/bin/missing",
          argv: ["/bin/missing"],
          env: {},
          cwd: "/",
          job: 0,
          fds: [],
          observeStart: true,
        },
        {
          attached: Promise.reject(new Error("attach lane failed")),
          open: () => true,
          registered() {},
          rollback: async () => {
            rolledBack = true
          },
        },
      ),
    ).rejects.toThrow("attach lane failed")
    while (confirmedPids.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(rolledBack).toBe(true)
    expect(confirmedPids).toEqual([child.pid])
    // Even if the parent immediately reaps the failed child row, the owner receipt holds -EIO.
    expect(
      waitIdDirectory(
        env.root.directory,
        env.root.pid,
        WaitIdType.P_PID,
        child.pid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        () => env.root.pid,
        () => {},
      ),
    ).toEqual({
      pid: child.pid,
      code: SigchldCode.CLD_EXITED,
      status: 126,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
    expect(findDirectoryProcess(env.root, child.pid)).toBeUndefined()
    expect(readSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(failures.EIO.wasi)
    expect(releaseSpawnStartReceipt(env.image.root, env.root.pid, child.pid)).toBe(0)
  })
})

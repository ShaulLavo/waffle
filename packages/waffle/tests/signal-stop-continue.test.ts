import { afterEach, describe, expect, test } from "bun:test"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad, controlStore } from "../proc/control.js"
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryState,
  findDirectoryProcess,
} from "../proc/directory.js"
import {
  claimOutcome,
  claimWaitEvent,
  clearWaitStopEvent,
  hasWaitContEvent,
  hasWaitStopEvent,
  outcomeWord,
  publishWaitContEvent,
  publishWaitStopEvent,
  readOutcome,
} from "../proc/outcome.js"
import {
  allocateOwnerRequestArea,
  OwnerRequestLane,
  type OwnerRequestArea,
} from "../proc/owner/lane.js"
import {
  encodeOwnerKillGroup,
  encodeOwnerKillPid,
  encodeOwnerSetpgid,
  encodeOwnerSetsid,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
} from "../proc/owner/request-codec.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js"
import {
  addLogicalMember,
  createLogicalStopStore,
  deliverLogicalJobControlSignal,
  hasCompletedLogicalStop,
  isLogicalProcessStopped,
  reconcilePendingLogicalStops,
  removeLogicalMember,
  requestLogicalStop,
} from "../proc/owner/stop.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import {
  JOB_STOP_ACK_FUTEX,
  jobStopSignal,
  jobStopToken,
  SIGNAL_PENDING,
  SIGNAL_SEALED,
  SignalDisposition,
  SignalMaskHow,
  SignalClaim,
} from "../proc/signals.js"
import { allocateTtyTable, TTY_JOB_CONTROL_RETRY, TtyIoctl } from "../proc/tty/table.js"
import { decodeTtyEndpointReply } from "../proc/tty/endpoint.js"
import { ExecutableRegistry } from "../proc/registry.js"
import {
  checkedWaitFlags,
  ProcessErrno,
  ProcessError,
  Signal,
  WaitFlag,
  ProcessExitKind,
  type ProcessExit,
  type SpawnRequest,
} from "../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { DescriptorTable } from "../core/descriptors.js"
import type { OwnerRoot } from "../proc/owner/spawn.js"
import { RunState } from "../proc/directory/admission.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

const testCodec = {
  export() {
    return { kind: "filesystem", resource: "file", kernelFd: 5 }
  },
  import(): never {
    throw new Error("unused")
  },
  discard() {},
}

const spawnReq = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
  ...overrides,
})

/** The filesystem context the direct owner's root runs in. */
const ROOT_CONTEXT = 77

function setupDirectOwner() {
  const launches = new Map<number, WorkerProcessTransport>()
  const notices: Extract<OwnerPageMessage, { type: "signal-notice" }>[] = []
  const errors: unknown[] = []
  const doorbell = new SharedArrayBuffer(8)
  const fault = new SharedArrayBuffer(4)
  const root = createWorkerProcessTransport({ capacity: 32 })
  const registry = new PipePublicationRegistry({ processCapacity: 32, cellsPerProcess: 4 })
  const ttyTable = allocateTtyTable()
  const vfsAllocator = new SharedArrayBuffer(8)
  Atomics.store(new Int32Array(vfsAllocator), 1, 1000)
  const ports: MessagePort[] = []
  let nextKey = 1

  const service = new ProcessOwnerService({
    postMessage(message: OwnerPageMessage) {
      if (message.type === "fault") errors.push(new Error(message.message))
      if (message.type === "launch" && message.payload.kind === "spawn") {
        launches.set(
          message.payload.transport.pid,
          message.payload.transport as WorkerProcessTransport,
        )
      }
      if (message.type === "signal-notice") notices.push(message)
    },
  })
  service.handle({ type: "doorbell", doorbell })
  service.handle({
    type: "root",
    key: 1,
    directory: root.directory,
    slot: root.slot,
    pid: root.pid,
    contextKey: ROOT_CONTEXT,
    identity: root.identity,
    pipeRegistry: registry.handle(),
    ttyTable,
    vfsAllocator,
  })

  function registerImage(transport: WorkerProcessTransport): {
    readonly key: number
    readonly owner: WorkerProcessOwner
    readonly area: OwnerRequestArea
    readonly lane: OwnerRequestLane
    readonly client: WorkerProcessClient
  } {
    const key = nextKey++
    const area = allocateOwnerRequestArea()
    const channel = new MessageChannel()
    ports.push(channel.port1, channel.port2)
    service.handle({
      type: "image",
      key,
      root: 1,
      directory: transport.directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      contextKey: 100 + key,
      caller: { contextKey: 100 + key, uid: 1000, gid: 1000, umask: 0o022 },
      lane: area.lane,
      body: area.body,
    })
    const owner: WorkerProcessOwner = {
      lane: area.lane,
      body: area.body,
      doorbell,
      fault,
      attachments: channel.port2,
    }
    const descriptors = new DescriptorTable()
    cleanup.push(() => descriptors.dispose())
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec: testCodec,
      postMessage() {},
      processOwner: owner,
    })
    return { key, owner, area, lane: new OwnerRequestLane(area, doorbell), client }
  }

  function wakeOwner(): void {
    const fn = Reflect.get(service, "onDoorbellWake") as () => void
    fn.call(service)
  }

  async function runLane(lane: OwnerRequestLane, body: Uint8Array): Promise<number> {
    const id = lane.publish(body)
    wakeOwner()
    const deadline = performance.now() + 2000
    while (lane.result(id) === undefined && performance.now() < deadline) {
      await Bun.sleep(1)
      wakeOwner()
    }
    const res = lane.result(id)
    if (res === undefined) throw new Error("expected owner reply")
    return res
  }

  function ownerRoot(): OwnerRoot {
    const roots = Reflect.get(service, "roots") as Map<number, OwnerRoot>
    return roots.get(1)!
  }

  cleanup.push(() => {
    service.handle({ type: "release-root", key: 1 })
    service.stop()
    for (const p of ports) p.close()
  })

  const rootImg = registerImage(root)
  return {
    root,
    rootImg,
    service,
    launches,
    notices,
    errors,
    registerImage,
    runLane,
    wakeOwner,
    ownerRoot,
  }
}

async function spawnChild(
  setup: ReturnType<typeof setupDirectOwner>,
  parent: ReturnType<ReturnType<typeof setupDirectOwner>["registerImage"]>,
  overrides: Partial<SpawnRequest> = {},
): Promise<{
  readonly pid: number
  readonly transport: WorkerProcessTransport
  readonly img: ReturnType<ReturnType<typeof setupDirectOwner>["registerImage"]>
}> {
  const pending = publishHostSpawn(parent.client, parent.client.pid, spawnReq(overrides))
  setup.wakeOwner()
  // Drain microtask turns for async spawn pipeline.
  for (let i = 0; i < 10; i++) {
    await Promise.resolve()
    setup.wakeOwner()
  }
  const pid = await pending
  const transport = setup.launches.get(pid)
  if (!transport) throw new Error(`missing launch transport for pid ${pid}`)
  const img = setup.registerImage(transport)
  return { pid, transport, img }
}

describe("OutcomeCell live stop/continue single-CAS linearization", () => {
  test("WUNTRACED/WCONTINUED consume-once, clearWaitStopEvent preserves WCONTINUED, and terminal claimOutcome wins", () => {
    const word = outcomeWord()
    expect(hasWaitStopEvent(word)).toBe(false)
    expect(hasWaitContEvent(word)).toBe(false)
    expect(claimWaitEvent(word, WaitFlag.UNTRACED | WaitFlag.CONTINUED)).toBeNull()

    // Publish stop -> readable by UNTRACED only, consumed once.
    expect(publishWaitStopEvent(word, Signal.SIGTSTP)).toBe(true)
    expect(hasWaitStopEvent(word)).toBe(true)
    expect(hasWaitContEvent(word)).toBe(false)
    expect(readOutcome(word)).toBeNull()
    expect(claimWaitEvent(word, WaitFlag.CONTINUED)).toBeNull()
    expect(claimWaitEvent(word, WaitFlag.UNTRACED)).toEqual({
      kind: "stopped",
      code: Signal.SIGTSTP,
    })
    expect(hasWaitStopEvent(word)).toBe(false)
    expect(claimWaitEvent(word, WaitFlag.UNTRACED)).toBeNull()

    // Publish stop then continue -> continue replaces unreported stop; consumed once by WCONTINUED.
    expect(publishWaitStopEvent(word, Signal.SIGSTOP)).toBe(true)
    expect(publishWaitContEvent(word)).toBe(true)
    expect(hasWaitStopEvent(word)).toBe(false)
    expect(hasWaitContEvent(word)).toBe(true)
    expect(claimWaitEvent(word, WaitFlag.UNTRACED)).toBeNull()
    expect(claimWaitEvent(word, WaitFlag.CONTINUED)).toEqual({
      kind: "continued",
      code: Signal.SIGCONT,
    })
    expect(hasWaitContEvent(word)).toBe(false)

    // clearWaitStopEvent preserves an unconsumed WCONTINUED event.
    expect(publishWaitContEvent(word)).toBe(true)
    expect(clearWaitStopEvent(word)).toBe(true)
    expect(hasWaitContEvent(word)).toBe(true)

    // Terminal outcome clears live wait bits and rejects subsequent stop/continue publications.
    const exit = claimOutcome(word, { kind: "exited", code: 255 })
    expect(exit).toEqual({ kind: "exited", code: 255, status: 255 })
    expect(hasWaitStopEvent(word)).toBe(false)
    expect(hasWaitContEvent(word)).toBe(false)
    expect(claimWaitEvent(word, WaitFlag.UNTRACED | WaitFlag.CONTINUED)).toBeNull()
    expect(publishWaitStopEvent(word, Signal.SIGSTOP)).toBe(false)
    expect(publishWaitContEvent(word)).toBe(false)
    expect(readOutcome(word)).toEqual({ kind: "exited", code: 255, status: 255 })
  })

  test("terminal exit-code extremes and start-failed errnos survive prior stop/continue cycles", () => {
    for (const code of [0, 1, 126, 127, 255]) {
      const w = outcomeWord()
      publishWaitStopEvent(w, Signal.SIGTTIN)
      publishWaitContEvent(w)
      expect(claimOutcome(w, { kind: "exited", code })).toEqual({
        kind: "exited",
        code,
        status: code,
      })
      expect(readOutcome(w)).toEqual({ kind: "exited", code, status: code })
    }
    for (const sig of [1, 9, 15, 34, 64]) {
      const w = outcomeWord()
      publishWaitStopEvent(w, Signal.SIGSTOP)
      expect(claimOutcome(w, { kind: "signaled", code: sig })).toEqual({
        kind: "signaled",
        code: sig,
        status: 128 + sig,
      })
    }
    const errWord = outcomeWord()
    publishWaitStopEvent(errWord, Signal.SIGTTOU)
    expect(claimOutcome(errWord, { kind: "start-failed", code: 2 })).toMatchObject({
      kind: "start-failed",
      code: 2,
      error: "ENOENT",
    })
  })

  test("checkedWaitFlags validates UNTRACED and CONTINUED bits strictly", () => {
    expect(checkedWaitFlags(0)).toBe(0)
    expect(checkedWaitFlags(WaitFlag.UNTRACED)).toBe(2)
    expect(checkedWaitFlags(WaitFlag.CONTINUED)).toBe(8)
    expect(checkedWaitFlags(WaitFlag.UNTRACED | WaitFlag.CONTINUED)).toBe(10)
    for (const bad of [-1, 1, 4, 16, 0x100, 1.5]) {
      expect(() => checkedWaitFlags(bad)).toThrow(ProcessError)
    }
  })
})

describe("Owner LogicalStopStore quiescence, multi-member barriers, exec handoff, and orphan lifecycle", () => {
  test("SIGSTOP requires member jobStopAck before WUNTRACED; SIGCONT clears pending stops and cancels incomplete stop preserving older WCONTINUED", async () => {
    const setup = setupDirectOwner()
    const { pid: childPid } = await spawnChild(setup, setup.rootImg, { pgroup: 0 })
    const childRow = findDirectoryProcess(setup.root, childPid)!

    // Issue SIGSTOP -> jobStop becomes non-zero, but stop is NOT complete until member acks!
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGSTOP)),
    ).toBe(0)
    const stopWord = controlLoad(childRow.signals.jobStop!, 0)
    expect(stopWord).not.toBe(0)
    expect(jobStopSignal(stopWord)).toBe(Signal.SIGSTOP)
    const token = jobStopToken(stopWord)
    expect(hasWaitStopEvent(childRow.signals.outcome)).toBe(false)
    expect(setup.rootImg.client.wait(setup.root.pid, childPid, WaitFlag.UNTRACED)).toBeNull()

    // Member parks and writes jobStopAck = token, then notifies owner doorbell.
    controlStore(childRow.signals.jobStopAck!, 0, token)
    setup.wakeOwner()
    expect(hasWaitStopEvent(childRow.signals.outcome)).toBe(true)
    expect(setup.rootImg.client.wait(setup.root.pid, childPid, WaitFlag.UNTRACED)).toEqual({
      kind: "stopped",
      code: Signal.SIGSTOP,
    })
    expect(setup.rootImg.client.wait(setup.root.pid, childPid, WaitFlag.UNTRACED)).toBeNull()

    // SIGCONT clears jobStop and publishes WCONTINUED (leave it unconsumed for the next check!).
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
    expect(hasWaitContEvent(childRow.signals.outcome)).toBe(true)

    // Start a second stop (incomplete: member does NOT ack!), then cancel it with SIGCONT ->
    // older unconsumed WCONTINUED MUST be preserved!
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGTSTP)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).not.toBe(0)
    expect(hasWaitStopEvent(childRow.signals.outcome)).toBe(false)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
    expect(hasWaitContEvent(childRow.signals.outcome)).toBe(true)
    expect(setup.rootImg.client.wait(setup.root.pid, childPid, WaitFlag.CONTINUED)).toEqual({
      kind: "continued",
      code: Signal.SIGCONT,
    })
    expect(setup.errors).toEqual([])
  })

  test("the run-state word reads sleeping while a stop waits on its members, stopped once they ack, and running after SIGCONT", async () => {
    const setup = setupDirectOwner()
    const { pid: childPid } = await spawnChild(setup, setup.rootImg, { pgroup: 0 })
    const childRow = findDirectoryProcess(setup.root, childPid)!
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.RUNNING)

    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGSTOP)),
    ).toBe(0)
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.SLEEPING)

    controlStore(
      childRow.signals.jobStopAck!,
      0,
      jobStopToken(controlLoad(childRow.signals.jobStop!, 0)),
    )
    setup.wakeOwner()
    expect(hasWaitStopEvent(childRow.signals.outcome)).toBe(true)
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.STOPPED)

    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.RUNNING)

    // A stop SIGCONT cancels before every member acks never reads as stopped.
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGTSTP)),
    ).toBe(0)
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.SLEEPING)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(childPid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(childRow.runState, 0)).toBe(RunState.RUNNING)
    expect(setup.errors).toEqual([])
  })

  test("the spawn turn binds the child's row to its filesystem context, and the root keeps its own", async () => {
    const setup = setupDirectOwner()
    const { pid: childPid } = await spawnChild(setup, setup.rootImg, { pgroup: 0 })
    const childRow = findDirectoryProcess(setup.root, childPid)!
    const rootRow = findDirectoryProcess(setup.root, setup.root.pid)!
    // The fixture's allocator hands out context keys from 1000.
    expect(controlLoad(childRow.context, 0)).toBeGreaterThanOrEqual(1000)
    expect(controlLoad(rootRow.context, 0)).toBe(ROOT_CONTEXT)
    expect(setup.errors).toEqual([])
  })

  test("pending blocked SIGTSTP stops when unblocked via SIGNAL_MASK or restored to default via SIGNAL_DISPOSITION; SIGCONT clears pending stops", async () => {
    const setup = setupDirectOwner()
    const child = await spawnChild(setup, setup.rootImg, { pgroup: 0 })
    const childRow = findDirectoryProcess(setup.root, child.pid)!

    // Block SIGTSTP -> send SIGTSTP -> stays pending, does NOT stop!
    const tstpBit = 1n << BigInt(Signal.SIGTSTP - 1)
    expect(
      await setup.runLane(child.img.lane, encodeOwnerSignalMask(SignalMaskHow.BLOCK, tstpBit)),
    ).toBe(0)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(child.pid, Signal.SIGTSTP)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
    expect(controlLoad(childRow.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )

    // SIGCONT clears pending blocked SIGTSTP so subsequent unblock does NOT stop!
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(child.pid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING).toBe(0)
    expect(
      await setup.runLane(child.img.lane, encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, tstpBit)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)

    // Block SIGTSTP again, send it, then unblock -> NOW triggers logical stop!
    expect(
      await setup.runLane(child.img.lane, encodeOwnerSignalMask(SignalMaskHow.BLOCK, tstpBit)),
    ).toBe(0)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(child.pid, Signal.SIGTSTP)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
    expect(
      await setup.runLane(child.img.lane, encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, tstpBit)),
    ).toBe(0)
    expect(jobStopSignal(controlLoad(childRow.signals.jobStop!, 0))).toBe(Signal.SIGTSTP)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(child.pid, Signal.SIGCONT)),
    ).toBe(0)

    // Catch SIGTSTP, deliver it (pending), then restore SIG_DFL via SIGNAL_DISPOSITION -> triggers stop!
    expect(
      await setup.runLane(
        child.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGTSTP, SignalDisposition.HANDLE),
      ),
    ).toBe(0)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(child.pid, Signal.SIGTSTP)),
    ).toBe(0)
    expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
    expect(controlLoad(childRow.signals.signalState, Signal.SIGTSTP) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )
    expect(
      await setup.runLane(
        child.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGTSTP, SignalDisposition.DEFAULT),
      ),
    ).toBe(0)
    expect(jobStopSignal(controlLoad(childRow.signals.jobStop!, 0))).toBe(Signal.SIGTSTP)
  })

  test("member queries follow the leader across updates and never expose a handler", async () => {
    const setup = setupDirectOwner()
    const leader = await spawnChild(setup, setup.rootImg)
    const set = (mode: number) =>
      setup.runLane(leader.img.lane, encodeOwnerSignalDisposition(Signal.SIGINT, mode))
    expect(await set(SignalDisposition.IGNORE)).toBe(0)
    const member = await spawnChild(setup, leader.img, { processKind: "thread" })
    const row = directoryState(member.transport)
    const query = () =>
      setup.runLane(
        member.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGINT, RuntimeSignalMode.QUERY),
      )
    expect(controlLoad(row.signals.signalState, Signal.SIGINT)).toBe(SIGNAL_SEALED)
    expect(await query()).toBe(SignalDisposition.IGNORE)
    expect(
      await setup.runLane(
        member.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGINT, SignalDisposition.HANDLE),
      ),
    ).toBe(-ProcessErrno.INVAL)
    expect(await query()).toBe(SignalDisposition.IGNORE)
    expect(await set(SignalDisposition.HANDLE)).toBe(0)
    expect(await query()).toBe(SignalDisposition.DEFAULT)
    for (const sig of [Signal.SIGINT, Signal.SIGTERM, Signal.SIGCHLD, Signal.SIGTSTP]) {
      expect(await setup.runLane(leader.img.lane, encodeOwnerKillPid(member.pid, sig))).toBe(0)
      expect(controlLoad(row.signals.signalState, sig)).toBe(SIGNAL_SEALED)
    }
    expect(controlLoad(row.signals.jobStop!, 0)).toBe(0)
    const send = (pid: number, signal: number) =>
      setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(pid, signal))
    expect(await send(member.pid, Signal.SIGSTOP)).toBe(0)
    expect(await send(member.pid, Signal.SIGCONT)).toBe(0)
    expect(jobStopSignal(controlLoad(row.signals.jobStop!, 0))).toBe(Signal.SIGSTOP)
    expect(await send(leader.pid, Signal.SIGCONT)).toBe(0)
    expect(controlLoad(row.signals.jobStop!, 0)).toBe(0)
    expect(readOutcome(row.signals.outcome)).toBeNull()
    expect(controlLoad(directoryState(leader.transport).signals.signalState, Signal.SIGINT)).toBe(
      SignalDisposition.HANDLE,
    )
  })

  test("multi-member logical process & exec handoff: requires all members quiescent, ignores stale generation image-stopped, and survives leader exit/reap", async () => {
    const setup = setupDirectOwner()
    const leader = await spawnChild(setup, setup.rootImg)
    const thread = await spawnChild(setup, leader.img, { processKind: "thread" })
    const leaderRow = findDirectoryProcess(setup.root, leader.pid)!
    const threadRow = findDirectoryProcess(setup.root, thread.pid)!

    // Request SIGSTOP on logical process -> both rows get the same stop token.
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(leader.pid, Signal.SIGSTOP)),
    ).toBe(0)
    const lWord = controlLoad(leaderRow.signals.jobStop!, 0)
    const tWord = controlLoad(threadRow.signals.jobStop!, 0)
    expect(lWord).toBe(tWord)
    const token = jobStopToken(lWord)

    // Leader acks alone -> NOT complete yet (thread still running!).
    controlStore(leaderRow.signals.jobStopAck!, 0, token)
    setup.wakeOwner()
    expect(hasWaitStopEvent(leaderRow.signals.outcome)).toBe(false)

    // Thread parks in native futex (JOB_STOP_ACK_FUTEX = -1) -> NOW complete!
    controlStore(threadRow.signals.jobStopAck!, 0, JOB_STOP_ACK_FUTEX)
    setup.wakeOwner()
    expect(hasWaitStopEvent(leaderRow.signals.outcome)).toBe(true)
    expect(setup.rootImg.client.wait(setup.root.pid, leader.pid, WaitFlag.UNTRACED)).toEqual({
      kind: "stopped",
      code: Signal.SIGSTOP,
    })

    // Resume via SIGCONT.
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(leader.pid, Signal.SIGCONT)),
    ).toBe(0)
    controlStore(leaderRow.signals.jobStopAck!, 0, 0)
    controlStore(threadRow.signals.jobStopAck!, 0, 0)
    expect(setup.rootImg.client.wait(setup.root.pid, leader.pid, WaitFlag.CONTINUED)).toEqual({
      kind: "continued",
      code: Signal.SIGCONT,
    })

    // Verify stale generation (pid, 1) image-stopped does NOT discharge successor (pid, 2) during exec handoff!
    const fakeRoot = setup.ownerRoot()
    const execChild = await spawnChild(setup, setup.rootImg, { pgroup: 0 })
    const execRow = findDirectoryProcess(setup.root, execChild.pid)!
    controlStore(execRow.imageAdmission, 0, 2)
    addLogicalMember(fakeRoot, execChild.pid, execRow.slot, execChild.pid, 2, execRow)
    requestLogicalStop(fakeRoot, execChild.pid, Signal.SIGSTOP, [execRow])
    removeLogicalMember(fakeRoot, execChild.pid, execChild.pid, 1)
    reconcilePendingLogicalStops(fakeRoot)
    expect(hasCompletedLogicalStop(fakeRoot, execChild.pid)).toBe(false)
    expect(hasWaitStopEvent(execRow.signals.outcome)).toBe(false)
    controlStore(
      execRow.signals.jobStopAck!,
      0,
      jobStopToken(controlLoad(execRow.signals.jobStop!, 0)),
    )
    reconcilePendingLogicalStops(fakeRoot)
    expect(hasCompletedLogicalStop(fakeRoot, execChild.pid)).toBe(true)
    expect(hasWaitStopEvent(execRow.signals.outcome)).toBe(true)

    // Leader exits and is collected while surviving typed thread keeps stopping and resuming!
    claimOutcome(leaderRow.signals.outcome, { kind: "exited", code: 0 })
    confirmDirectoryProcess(leader.transport)
    setup.service.handle({
      type: "image-stopped",
      root: 1,
      logicalPid: leader.pid,
      pid: leader.pid,
      generation: 1,
    })
    collectDirectoryProcess(leader.transport)
    expect(findDirectoryProcess(setup.root, leader.pid)).toBeUndefined()
    const stopRes = deliverLogicalJobControlSignal(
      fakeRoot,
      leader.pid,
      [threadRow],
      Signal.SIGSTOP,
    )
    expect(stopRes.stopped).toBe(true)
    expect(isLogicalProcessStopped(fakeRoot, leader.pid)).toBe(true)
    controlStore(
      threadRow.signals.jobStopAck!,
      0,
      jobStopToken(controlLoad(threadRow.signals.jobStop!, 0)),
    )
    reconcilePendingLogicalStops(fakeRoot)
    expect(hasCompletedLogicalStop(fakeRoot, leader.pid)).toBe(true)
    deliverLogicalJobControlSignal(fakeRoot, leader.pid, [threadRow], Signal.SIGCONT)
    expect(isLogicalProcessStopped(fakeRoot, leader.pid)).toBe(false)
  })

  test("orphaned process group lifecycle: single SIGHUP+SIGCONT on orphan edge, catchable stop suppressed while SIGSTOP still stops", async () => {
    const setup = setupDirectOwner()
    const s = await spawnChild(setup, setup.rootImg, { setsid: true })
    const p = await spawnChild(setup, s.img)
    const c = await spawnChild(setup, p.img, { pgroup: 0 })
    const cRow = findDirectoryProcess(setup.root, c.pid)!

    // Catch SIGHUP on child C so SIGHUP sets SIGNAL_PENDING without killing C!
    expect(
      await setup.runLane(
        c.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGHUP, SignalDisposition.HANDLE),
      ),
    ).toBe(0)

    // Stop child C via SIGTSTP and ack it so group C has a completed stopped member.
    expect(await setup.runLane(p.img.lane, encodeOwnerKillGroup(c.pid, Signal.SIGTSTP))).toBe(0)
    const tok = jobStopToken(controlLoad(cRow.signals.jobStop!, 0))
    expect(tok).toBeGreaterThan(0)
    controlStore(cRow.signals.jobStopAck!, 0, tok)
    setup.wakeOwner()
    expect(hasWaitStopEvent(cRow.signals.outcome)).toBe(true)

    // Parent P exits -> group C becomes newly orphaned -> owner delivers SIGHUP + SIGCONT once!
    claimOutcome(findDirectoryProcess(setup.root, p.pid)!.signals.outcome, {
      kind: "exited",
      code: 0,
    })
    confirmDirectoryProcess(p.transport)
    setup.service.handle({ type: "tty-process-exit", root: 1, logicalPid: p.pid })
    expect(controlLoad(cRow.signals.signalState, Signal.SIGHUP) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )
    expect(controlLoad(cRow.signals.jobStop!, 0)).toBe(0)
    expect(hasWaitContEvent(cRow.signals.outcome)).toBe(true)

    // In the now-orphaned group C, catchable SIGTSTP is suppressed, while SIGSTOP STILL stops!
    const fakeRoot = setup.ownerRoot()
    const suppressed = deliverLogicalJobControlSignal(fakeRoot, c.pid, [cRow], Signal.SIGTSTP, {
      isOrphaned: true,
    })
    expect(suppressed.stopped).toBe(false)
    expect(controlLoad(cRow.signals.jobStop!, 0)).toBe(0)

    expect(await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(c.pid, Signal.SIGSTOP))).toBe(
      0,
    )
    expect(jobStopSignal(controlLoad(cRow.signals.jobStop!, 0))).toBe(Signal.SIGSTOP)
    expect(await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(c.pid, Signal.SIGCONT))).toBe(
      0,
    )

    // Verify orphan transition via setsid (parent leaves session s -> c2's group becomes newly orphaned!).
    const p2 = await spawnChild(setup, s.img)
    const c2 = await spawnChild(setup, p2.img, { pgroup: 0 })
    const c2Row = findDirectoryProcess(setup.root, c2.pid)!
    expect(
      await setup.runLane(
        c2.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGHUP, SignalDisposition.HANDLE),
      ),
    ).toBe(0)
    expect(await setup.runLane(p2.img.lane, encodeOwnerKillPid(c2.pid, Signal.SIGSTOP))).toBe(0)
    controlStore(c2Row.signals.jobStopAck!, 0, jobStopToken(controlLoad(c2Row.signals.jobStop!, 0)))
    setup.wakeOwner()
    expect(await setup.runLane(p2.img.lane, encodeOwnerSetsid())).toBe(p2.pid)
    expect(controlLoad(c2Row.signals.signalState, Signal.SIGHUP) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )
    expect(controlLoad(c2Row.signals.jobStop!, 0)).toBe(0)

    expect(createLogicalStopStore().logicalStops.size).toBe(0)
    expect(encodeOwnerSetpgid(0, 0).byteLength).toBeGreaterThan(0)
  })

  test("unclaimed TTY request stays visible under cancelParked and only the leader can receive a caught SIGCONT", async () => {
    const setup = setupDirectOwner()
    // Session leader S opens a PTY and acquires it as controlling TTY.
    const s = await spawnChild(setup, setup.rootImg, { setsid: true })
    const openRes = await setup.runLane(s.img.lane, encodeOwnerTtyOpenpt(0))
    expect(openRes).toBe(0)
    const masterId = decodeTtyEndpointReply(s.img.lane.reply(1)).endpointId
    expect(
      await setup.runLane(
        s.img.lane,
        encodeOwnerTtyIoctl(masterId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
      ),
    ).toBe(0)
    expect(await setup.runLane(s.img.lane, encodeOwnerTtyOpenPeer(masterId, 0))).toBe(0)
    const slaveId = decodeTtyEndpointReply(s.img.lane.reply(3)).endpointId

    // 1. Unclaimed PENDING TTY request refuses cancelParked (stays visible to owner to claim!).
    const pendingId = s.img.lane.publish(encodeOwnerTtyRead(slaveId, 16, true))
    expect(s.img.lane.cancelParked(pendingId)).toBe(false)
    // Regular cancel still works on PENDING, or owner claims it cleanly.
    setup.wakeOwner()
    const deadline = performance.now() + 2000
    while (s.img.lane.result(pendingId) === undefined && performance.now() < deadline) {
      await Bun.sleep(1)
      setup.wakeOwner()
    }
    expect(s.img.lane.result(pendingId)).toBe(-6) // -EAGAIN (nonblocking read)

    // Both callers have terminal waiters. Only the leader can take the signal.
    const worker = await spawnChild(setup, s.img, { pgroup: 0 })
    const thread = await spawnChild(setup, worker.img, { processKind: "thread" })
    const workerRow = findDirectoryProcess(setup.root, worker.pid)!
    const threadRow = findDirectoryProcess(setup.root, thread.pid)!
    // Catch SIGCONT on the leader.
    expect(
      await setup.runLane(
        worker.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGCONT, SignalDisposition.HANDLE),
      ),
    ).toBe(0)
    const contBit = 1n << BigInt(Signal.SIGCONT - 1)
    expect(
      await setup.runLane(thread.img.lane, encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, contBit)),
    ).toBe(-ProcessErrno.INVAL)
    expect(
      await setup.runLane(worker.img.lane, encodeOwnerSignalMask(SignalMaskHow.BLOCK, contBit)),
    ).toBe(0)
    // A waiter in the member cannot bypass the leader's block.
    const fakeRoot = setup.ownerRoot()
    const recordStopped = Reflect.get(fakeRoot.ttys, "recordStoppedTtyWaiter") as (
      logicalPid: number,
      imageKey: number,
    ) => void
    recordStopped.call(fakeRoot.ttys, worker.pid, worker.img.key)
    recordStopped.call(fakeRoot.ttys, worker.pid, thread.img.key)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(worker.pid, Signal.SIGCONT)),
    ).toBe(0)
    expect(controlLoad(threadRow.signals.signalState, Signal.SIGCONT) & SIGNAL_PENDING).toBe(0)
    expect(controlLoad(threadRow.signals.interrupt, 0)).toBe(0)
    expect(controlLoad(workerRow.signals.signalState, Signal.SIGCONT) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )
    expect(controlLoad(workerRow.signals.interrupt, 0)).toBe(0)

    // 3. Single-snapshot session leader exit with controlling TTY delivers SIGHUP+SIGCONT once!
    expect(
      await setup.runLane(
        worker.img.lane,
        encodeOwnerSignalDisposition(Signal.SIGHUP, SignalDisposition.HANDLE),
      ),
    ).toBe(0)
    expect(
      await setup.runLane(setup.rootImg.lane, encodeOwnerKillPid(worker.pid, Signal.SIGSTOP)),
    ).toBe(0)
    const stopTok = jobStopToken(controlLoad(workerRow.signals.jobStop!, 0))
    controlStore(workerRow.signals.jobStopAck!, 0, stopTok)
    controlStore(threadRow.signals.jobStopAck!, 0, stopTok)
    setup.wakeOwner()
    expect(hasWaitStopEvent(workerRow.signals.outcome)).toBe(true)

    // Move worker into foreground of s's controlling TTY, then exit session leader s.
    expect(
      await setup.runLane(
        s.img.lane,
        encodeOwnerTtyIoctl(slaveId, TtyIoctl.TIOCSPGRP, worker.pid, new Uint8Array(0)),
      ),
    ).toBe(0)
    const noticesBefore = setup.notices.length
    claimOutcome(findDirectoryProcess(setup.root, s.pid)!.signals.outcome, {
      kind: "exited",
      code: 0,
    })
    confirmDirectoryProcess(s.transport)
    setup.service.handle({ type: "tty-session-leader-exit", root: 1, sessionId: s.pid })
    // Worker received SIGHUP (pending, caught) and SIGCONT (resumed), with no duplicate SIGHUP!
    expect(controlLoad(workerRow.signals.signalState, Signal.SIGHUP) & SIGNAL_PENDING).toBe(
      SIGNAL_PENDING,
    )
    expect(controlLoad(workerRow.signals.jobStop!, 0)).toBe(0)
    expect(hasWaitContEvent(workerRow.signals.outcome)).toBe(true)
    const hupNotices = setup.notices
      .slice(noticesBefore)
      .filter((n) => n.signal === Signal.SIGHUP && n.pids.includes(worker.pid))
    expect(hupNotices.length).toBeLessThanOrEqual(1)
    expect(TTY_JOB_CONTROL_RETRY).toBe(-1024)
  })
})

describe("End-to-end real Runtime + Workers stop/continue, WUNTRACED/WCONTINUED, poll kinds 8/9, and SIGKILL", () => {
  test("parent spawns real Wasm child, stops/continues via SIGSTOP/SIGCONT with poll(8/9) & wait_pid, and kills stopped child with SIGKILL", async () => {
    const childWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (memory (export "memory") 1)
        (data (i32.const 16) "R")
        (func (export "_start")
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 4))
          (drop (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
          (call $proc_exit (i32.const 0))
        )
      )
    `
    const spawnJson = JSON.stringify({
      executable: "/bin/child",
      argv: ["/bin/child"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [
        { parent: 10, child: 0 },
        { parent: 13, child: 1 },
      ],
    })
    const escapedJson = Array.from(
      new TextEncoder().encode(spawnJson),
      (b) => "\\" + b.toString(16).padStart(2, "0"),
    ).join("")
    const parentWat = `
      (module
        (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
        (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
        (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
        (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
        (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 512) "${escapedJson}")
        (data (i32.const 16) "X")
        (func $fail (param $code i32)
          (call $proc_exit (local.get $code))
        )
        (func (export "_start")
          (local $child i32)
          (local $p1r i32)
          (local $p1w i32)
          (local $p2r i32)
          (local $p2w i32)
          (if (call $pipe (i32.const 100)) (then (call $fail (i32.const 10))))
          (local.set $p1r (i32.load (i32.const 100)))
          (local.set $p1w (i32.load (i32.const 104)))
          (if (call $pipe (i32.const 108)) (then (call $fail (i32.const 11))))
          (local.set $p2r (i32.load (i32.const 108)))
          (local.set $p2w (i32.load (i32.const 112)))
          (if (i32.lt_s (call $fd_dup (local.get $p1r) (i32.const 10) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 12))))
          (if (i32.lt_s (call $fd_dup (local.get $p1w) (i32.const 11) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 13))))
          (if (i32.lt_s (call $fd_dup (local.get $p2r) (i32.const 12) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 14))))
          (if (i32.lt_s (call $fd_dup (local.get $p2w) (i32.const 13) (i32.const 2)) (i32.const 0)) (then (call $fail (i32.const 15))))

          ;; Spawn child #1.
          (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnJson.length})))
          (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $fail (i32.const 16))))

          ;; Wait for child's "R" byte so child is running and entering fd_read.
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 12) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 17))))

          ;; Send SIGSTOP (19).
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 18))))

          ;; Poll CHILD_STOPPED (kind 8) twice to prove level-triggered & non-consuming!
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $child))
          (i64.store (i32.const 208) (i64.const 88))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 19))))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const 0) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 20))))

          ;; Consume with waitid(P_PID, child, WSTOPPED|WNOHANG=3) -> si_code=5 (CLD_STOPPED), si_status=19.
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 21))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 5)) (then (call $fail (i32.const 22))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 19)) (then (call $fail (i32.const 23))))
          ;; Second waitid(WSTOPPED|WNOHANG) returns 0 with si_pid=0 because event was consumed once!
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 24))))
          (if (i32.ne (i32.load (i32.const 300)) (i32.const 0)) (then (call $fail (i32.const 24))))

          ;; Send SIGCONT (18) and poll CHILD_CONTINUED (kind 9).
          (if (call $kill (local.get $child) (i32.const 18)) (then (call $fail (i32.const 25))))
          (i32.store (i32.const 200) (i32.const 9))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 26))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 9) (i32.const 300)) (then (call $fail (i32.const 27))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 6)) (then (call $fail (i32.const 28))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 18)) (then (call $fail (i32.const 29))))

          ;; Feed 1 byte on pipe so resumed child finishes and exits 0.
          (i32.store (i32.const 0) (i32.const 16))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_write (i32.const 11) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 30))))
          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 31))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 5) (i32.const 300)) (then (call $fail (i32.const 32))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 1)) (then (call $fail (i32.const 33))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 0)) (then (call $fail (i32.const 34))))

          ;; Spawn child #2, stop it with SIGSTOP, then kill the stopped child with SIGKILL (9)!
          (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnJson.length})))
          (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $fail (i32.const 35))))
          (i32.store (i32.const 0) (i32.const 32))
          (i32.store (i32.const 4) (i32.const 1))
          (if (call $fd_read (i32.const 12) (i32.const 0) (i32.const 1) (i32.const 8)) (then (call $fail (i32.const 36))))
          (if (call $kill (local.get $child) (i32.const 19)) (then (call $fail (i32.const 37))))
          (i32.store (i32.const 200) (i32.const 8))
          (i32.store (i32.const 204) (local.get $child))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 38))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 3) (i32.const 300)) (then (call $fail (i32.const 39))))
          (if (call $kill (local.get $child) (i32.const 9)) (then (call $fail (i32.const 40))))
          (i32.store (i32.const 200) (i32.const 2))
          (if (i32.ne (call $poll (i32.const 200) (i32.const 1) (i32.const -1) (i32.const 256)) (i32.const 1)) (then (call $fail (i32.const 41))))
          (if (call $waitid (i32.const 1) (local.get $child) (i32.const 5) (i32.const 300)) (then (call $fail (i32.const 42))))
          (if (i32.ne (i32.load (i32.const 304)) (i32.const 2)) (then (call $fail (i32.const 43))))
          (if (i32.ne (i32.load (i32.const 308)) (i32.const 9)) (then (call $fail (i32.const 44))))

          (drop (call $fd_close (i32.const 10)))
          (drop (call $fd_close (i32.const 11)))
          (drop (call $fd_close (i32.const 12)))
          (drop (call $fd_close (i32.const 13)))
          (call $proc_exit (i32.const 0))
        )
      )
    `

    const [childBytes, parentBytes] = await Promise.all([
      compileWat("child.wat", childWat),
      compileWat("parent.wat", parentWat),
    ])

    const runtime = createPreview1Runtime()
    cleanup.push(() => runtime.dispose())

    await runtime.filesystem.writeFile("/bin/child", childBytes, { mode: 0o755 })
    await runtime.filesystem.writeFile("/bin/parent", parentBytes, { mode: 0o755 })
    runtime.registerProgram("/bin/child", { adapter: "preview1", source: childBytes })
    runtime.registerProgram("/bin/parent", { adapter: "preview1", source: parentBytes })

    const res = await runtime.run("/bin/parent", [], { deadlineMs: 30_000 })
    expect(res.exit).toEqual({ kind: "exited", code: 0, status: 0 })
  }, 30_000)

  const childModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  const createDirectorySupervisorFixture = () => {
    const errors: unknown[] = []
    const registry = new ExecutableRegistry()
    registry.register("/bin/child", { module: childModule, adapter: "preview1" })
    const owned = ownedSupervisor({
      registry,
      stopImage: async () => {},
      launch: () => ({ terminate() {} }),
      onError: (error) => errors.push(error),
    })
    cleanup.push(() => owned.dispose())
    // An independent job, admitted and started the way the page admits an owner spawn.
    const spawnChild = async () => {
      const pid = await owned.spawn({
        executable: "/bin/child",
        argv: ["/bin/child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
      })
      await owned.supervisor.start(pid)
      const handle = owned.transport(pid)
      return { pid, handle, state: directoryState(handle) }
    }
    return { supervisor: owned.supervisor, rootPid: owned.root, spawnChild, errors }
  }

  test("late defaultSignal/observeSignal/kill after shared row collection during async quiescent confirmation do not throw", async () => {
    const { supervisor, rootPid, spawnChild, errors } = createDirectorySupervisorFixture()
    const collectedChild = await spawnChild()
    const uncollectedChild = await spawnChild()
    const collectedExit = Promise.withResolvers<unknown>()
    supervisor.onChildExit((event) => {
      if (event.pid === collectedChild.pid) collectedExit.resolve(event.result)
    })
    const releaseCollected = Promise.withResolvers<void>()
    const releaseUncollected = Promise.withResolvers<void>()
    const collectedReady = Promise.withResolvers<void>()
    const uncollectedReady = Promise.withResolvers<void>()

    supervisor.onProcessQuiescent((event) => {
      if (event.pid === collectedChild.pid) {
        confirmDirectoryProcess(collectedChild.handle)
        collectDirectoryProcess(collectedChild.handle)
        collectedReady.resolve()
        return releaseCollected.promise
      }
      if (event.pid === uncollectedChild.pid) {
        uncollectedReady.resolve()
        return releaseUncollected.promise
      }
      return undefined
    })

    supervisor.kill(collectedChild.pid, Signal.SIGKILL)
    supervisor.kill(uncollectedChild.pid, Signal.SIGKILL)
    await Promise.all([collectedReady.promise, uncollectedReady.promise])

    expect(supervisor.get(collectedChild.pid)?.revoked).toBe(true)
    expect(supervisor.get(collectedChild.pid)?.result).toBeNull()
    expect(supervisor.get(uncollectedChild.pid)?.revoked).toBe(true)
    expect(supervisor.get(uncollectedChild.pid)?.result).toBeNull()

    // Late worker default-signal exit and observeSignal during async confirmation must not throw on a collected row.
    expect(() => supervisor.defaultSignal(collectedChild.pid, Signal.SIGKILL)).not.toThrow()
    expect(() => supervisor.observeSignal(collectedChild.pid, Signal.SIGKILL)).not.toThrow()

    // kill() on a revoked+collected row reports ESRCH; on a revoked+uncollected row succeeds without touching outcome.
    let collectedKillErr: unknown
    try {
      supervisor.kill(collectedChild.pid, Signal.SIGTERM)
    } catch (error) {
      collectedKillErr = error
    }
    expect(collectedKillErr).toBeInstanceOf(ProcessError)
    expect((collectedKillErr as ProcessError).errno).toBe(ProcessErrno.SRCH)
    expect(() => supervisor.kill(uncollectedChild.pid, Signal.SIGTERM)).not.toThrow()

    releaseCollected.resolve()
    releaseUncollected.resolve()
    // Another observer collected the shared row, so the page's wait reports ECHILD for it.
    let collectedWait: unknown
    try {
      void supervisor.waitForExit(rootPid, collectedChild.pid)
    } catch (error) {
      collectedWait = error
    }
    expect(collectedWait).toBeInstanceOf(ProcessError)
    expect((collectedWait as ProcessError).errno).toBe(ProcessErrno.CHILD)
    // The released confirmation still finishes the collected child's retirement and publishes its exit.
    const killed: ProcessExit = {
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGKILL,
      status: 137,
    }
    expect(await collectedExit.promise).toEqual(killed)
    expect(await supervisor.waitForExit(rootPid, uncollectedChild.pid)).toEqual(killed)
    expect(errors).toEqual([])
  })

  test("dispose while a collected child is held open in async quiescent confirmation completes teardown for remaining records", async () => {
    const { supervisor, rootPid, spawnChild, errors } = createDirectorySupervisorFixture()
    const collectedChild = await spawnChild()
    const liveSibling = await spawnChild()
    const releaseCollected = Promise.withResolvers<void>()
    const collectedReady = Promise.withResolvers<void>()

    supervisor.onProcessQuiescent((event) => {
      if (event.pid !== collectedChild.pid) return undefined
      confirmDirectoryProcess(collectedChild.handle)
      collectDirectoryProcess(collectedChild.handle)
      collectedReady.resolve()
      return releaseCollected.promise
    })

    const exits = new Map<number, unknown>()
    supervisor.onChildExit((event) => exits.set(event.pid, event.result))
    supervisor.kill(collectedChild.pid, Signal.SIGKILL)
    await collectedReady.promise
    expect(supervisor.get(collectedChild.pid)?.revoked).toBe(true)
    expect(supervisor.get(collectedChild.pid)?.result).toBeNull()

    // Dispose while collectedChild's row is already collected and its confirmation gate is still open.
    expect(() => supervisor.dispose()).not.toThrow()
    expect(supervisor.get(collectedChild.pid)).toBeUndefined()
    expect(supervisor.get(liveSibling.pid)).toBeUndefined()
    expect(supervisor.get(rootPid)).toBeUndefined()
    // Teardown kills the live sibling and retires its row; its exit publishes before the row goes.
    expect(exits.get(liveSibling.pid)).toEqual({
      kind: "signaled",
      code: Signal.SIGKILL,
      status: 137,
    })
    expect(findDirectoryProcess(liveSibling.handle, liveSibling.pid)).toBeUndefined()

    releaseCollected.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(errors).toEqual([])
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { receiveMessageOnPort, type MessagePort as NodePort } from "node:worker_threads"
import { controlLoad } from "../core/control/cells.ts"
import { ENOSYS } from "../core/control/errno.ts"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.ts"
import { directoryJob, directoryState, reserveDirectoryProcess } from "../proc/directory.ts"
import { JobLifetimeWord } from "../proc/directory/admission.ts"
import { ProcessIdentityAllocator } from "../proc/identity.ts"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.ts"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import {
  decodeOwnerRequestFrame,
  encodeOwnerRequest,
  encodeOwnerSignalMask,
  OwnerRequestKind,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.ts"
import { ProcessOwnerService } from "../proc/owner/service.ts"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"
import { claimOutcome, readOutcome } from "../proc/outcome.ts"
import { PipePublicationRegistry } from "../proc/pipe/registry.ts"
import {
  CATCHABLE_SIGNALS_MASK,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalMaskHow,
  requestSignal,
  signalMask,
} from "../proc/signals.ts"
import { JobLifetime, ProcessErrno, ProcessError, ProcessExitKind, Signal } from "../proc/types.ts"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { reserveOwnerChild } from "./owner-harness.ts"
import { InProcessOwnerWorker, ownerHostOver } from "./owner-page-helpers.ts"
import { createTestVfsIdentity } from "./vfs-test-fs.ts"
import { mountOwnerRoot } from "./fixtures/owner-root.ts"

const ROOT_KEY = 1
const LEADER_IMAGE = 1
const MAIN_IMAGE = 2
const OTHER_MAIN_IMAGE = 3
/** Image keys the page gives thread images in these tests. */
const THREAD_IMAGE = 10
const MAX_PROCESS_THREADS = 4
const START_ARG = 0xfeed_beef
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

/** Wait for `predicate`, failing at the fixture's hang cap. */
const waitUntil = (predicate: () => boolean) => eventually(predicate, true)

/** The owner with a session leader and two child processes, each with a launched main image. */
function mountOwner(
  options: { readonly acknowledgeSignals?: boolean; readonly capacity?: number } = {},
) {
  const { doorbell, leader, pages, service } = mountOwnerRoot(
    { key: ROOT_KEY, contextKey: CALLER.contextKey, ...options },
    cleanup,
  )
  const register = (key: number, process: typeof leader) => {
    const area = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.IMAGE,
      key,
      root: ROOT_KEY,
      directory: process.directory,
      slot: process.slot,
      pid: process.pid,
      generation: controlLoad(directoryState(process).imageAdmission, 0),
      contextKey: CALLER.contextKey,
      caller: CALLER,
      lane: area.lane,
      body: area.body,
      parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    })
    return new OwnerRequestLane(area, doorbell)
  }
  register(LEADER_IMAGE, leader)
  const child = reserveOwnerChild(leader)
  const other = reserveOwnerChild(leader)
  const main = register(MAIN_IMAGE, child)
  register(OTHER_MAIN_IMAGE, other)

  const launches = () =>
    pages.flatMap((message) =>
      message.type === OwnerPageType.THREAD_LAUNCH ? [message.payload] : [],
    )
  const settled = (key: number) =>
    pages.some((message) => message.type === OwnerPageType.IMAGE_SETTLED && message.key === key)
  /** Publish `thread-spawn` on `lane` and wait for the page's launch request. */
  const spawn = async (lane: OwnerRequestLane) => {
    const before = launches().length
    const id = lane.publish(encodeOwnerThreadSpawn(START_ARG))
    await waitUntil(() => launches().length > before || lane.result(id) !== undefined)
    return { id, payload: launches()[before] }
  }
  /** Bind a thread image to `payload`'s reservation; returns its park lane and request lane. */
  const admit = (
    payload: ThreadLaunchPayload,
    key: number,
    mainImage = payload.mainImage,
    kickPort?: MessagePort,
  ) => {
    const area = allocateOwnerRequestArea()
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key,
      mainImage,
      ticket: payload.ticket,
      kickPort,
      lane: area.lane,
      body: area.body,
      parkLane,
    })
    return { permit: () => new Int32Array(parkLane)[ParkLaneWord.PERMIT], area }
  }
  const result = async (lane: OwnerRequestLane, id: number) => {
    await waitUntil(() => lane.result(id) !== undefined)
    return lane.result(id)
  }
  return {
    service,
    leader,
    child,
    other,
    main,
    doorbell,
    pages,
    register,
    launches,
    settled,
    spawn,
    admit,
    result,
  }
}

/** The receiving image has not taken its end yet. Inspect the queue without starting a handler. */
function kickPair() {
  const { port1, port2 } = new MessageChannel()
  cleanup.push(() => {
    port1.close()
    port2.close()
  })
  const reachesPeer = () => {
    port1.postMessage("kick")
    return receiveMessageOnPort(port2 as MessagePort & NodePort)?.message === "kick"
  }
  return { kickPort: port1, reachesPeer }
}

function threadRegistration(kickPort: MessagePort) {
  return {
    type: OwnerControlType.ADMIT_THREAD,
    key: THREAD_IMAGE,
    mainImage: MAIN_IMAGE,
    ticket: 1,
    ...allocateOwnerRequestArea(),
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    kickPort,
  } as const
}

describe("a refused image's bootstrap kick port", () => {
  test("an expired spawn ticket revokes the permit before receive but keeps the peer until retirement", async () => {
    const owner = mountOwner()
    const { payload } = await owner.spawn(owner.main)
    owner.service.handle({ type: OwnerControlType.THREAD_FAILED, ticket: payload!.ticket })
    const { kickPort, reachesPeer } = kickPair()
    const image = owner.admit(payload!, THREAD_IMAGE, MAIN_IMAGE, kickPort)
    expect(image.permit()).toBe(PermitState.REVOKED)
    expect(kickPort.onmessage).toBeNull()
    expect(reachesPeer()).toBe(true)
    owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
    expect(reachesPeer()).toBe(false)
    await waitUntil(() => owner.settled(THREAD_IMAGE))
  })

  test("a missing main leaves no scannable lane and stop closes the refused peer", () => {
    const { service, doorbell } = mountOwnerRoot(
      { key: ROOT_KEY, contextKey: CALLER.contextKey },
      cleanup,
    )
    const { kickPort, reachesPeer } = kickPair()
    const message = threadRegistration(kickPort)
    const writer = new OwnerRequestLane(message, doorbell)
    const id = writer.publish(encodeOwnerThreadSpawn(START_ARG))
    service.handle(message)
    expect(new Int32Array(message.parkLane)[ParkLaneWord.PERMIT]).toBe(PermitState.REVOKED)
    expect(new OwnerLaneView(message).pending()).toBe(id)
    expect(kickPort.onmessage).toBeNull()
    expect(reachesPeer()).toBe(true)
    service.stop()
    expect(reachesPeer()).toBe(false)
  })

  test.each([
    { reason: "missing root", root: ROOT_KEY + 1, ttyTransfers: [] },
    { reason: "missing TTY transfer", root: ROOT_KEY, ttyTransfers: [1] },
  ])(
    "a main refused for $reason keeps its peer until the unposted image retires",
    ({ root, ttyTransfers }) => {
      const { service, leader } = mountOwnerRoot(
        { key: ROOT_KEY, contextKey: CALLER.contextKey },
        cleanup,
      )
      const { kickPort, reachesPeer } = kickPair()
      const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
      service.handle({
        type: OwnerControlType.IMAGE,
        key: MAIN_IMAGE,
        root,
        ttyTransfers,
        directory: leader.directory,
        slot: leader.slot,
        pid: leader.pid,
        generation: 1,
        contextKey: CALLER.contextKey,
        caller: CALLER,
        ...allocateOwnerRequestArea(),
        parkLane,
        kickPort,
      })
      expect(new Int32Array(parkLane)[ParkLaneWord.PERMIT]).toBe(PermitState.REVOKED)
      expect(reachesPeer()).toBe(true)
      service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: MAIN_IMAGE })
      expect(reachesPeer()).toBe(false)
    },
  )

  test("a page post failure releases outstanding refused peers", () => {
    const service = new ProcessOwnerService({
      postMessage(message) {
        if (message.type === OwnerPageType.ROOT_RETIRED) throw new Error("page stopped")
      },
    })
    cleanup.push(() => service.stop())
    service.handle({
      type: OwnerControlType.DOORBELL,
      doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
    })
    const { kickPort, reachesPeer } = kickPair()
    service.handle(threadRegistration(kickPort))
    expect(reachesPeer()).toBe(true)
    service.handle({ type: OwnerControlType.RELEASE_ROOT, key: ROOT_KEY })
    expect(reachesPeer()).toBe(false)
  })

  test("without a doorbell no image can be posted and the refused peer closes immediately", () => {
    const worker = new InProcessOwnerWorker()
    cleanup.push(() => worker.terminate())
    const { kickPort, reachesPeer } = kickPair()
    const message = threadRegistration(kickPort)
    worker.handle(message)
    expect(new Int32Array(message.parkLane)[ParkLaneWord.PERMIT]).toBe(PermitState.REVOKED)
    expect(reachesPeer()).toBe(false)
  })
})

describe("thread-spawn frame", () => {
  test("carries the start argument as an unsigned 32-bit value", () => {
    const frame = decodeOwnerRequestFrame(encodeOwnerThreadSpawn(0xffff_ffff))
    expect(frame).toEqual({ kind: OwnerRequestKind.THREAD_SPAWN, startArg: 0xffff_ffff })
  })

  test("a frame of any other length is EINVAL", () => {
    const frame = encodeOwnerThreadSpawn(1)
    const long = new Uint8Array(frame.length + 1)
    long.set(frame)
    for (const bytes of [frame.subarray(0, frame.length - 1), long]) {
      let error: unknown
      try {
        decodeOwnerRequestFrame(bytes)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(ProcessError)
      expect((error as ProcessError).errno).toBe(ProcessErrno.INVAL)
    }
  })
})

describe("owner thread-spawn", () => {
  test("the caller gets the thread id once the bound image reports its start", async () => {
    const owner = mountOwner()
    const { id, payload } = await owner.spawn(owner.main)
    expect(payload).toMatchObject({
      creator: MAIN_IMAGE,
      mainImage: MAIN_IMAGE,
      pid: owner.child.pid,
      tid: 2,
      startArg: START_ARG,
    })
    const image = owner.admit(payload!, THREAD_IMAGE)
    expect(image.permit()).toBe(PermitState.GRANTED)
    expect(owner.main.result(id)).toBeUndefined()

    owner.service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
    expect(await owner.result(owner.main, id)).toBe(2)
    // Only an accepted start report lets the image enter `wasi_thread_start`.
    expect(image.permit()).toBe(PermitState.ENTERED)
  })

  test("a start report from an image the page retired lets nothing enter", async () => {
    const owner = mountOwner()
    const { payload } = await owner.spawn(owner.main)
    const image = owner.admit(payload!, THREAD_IMAGE)
    owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
    owner.service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
    expect(image.permit()).toBe(PermitState.GRANTED)
  })

  test("a thread asking for a thread launches into its epoch's main image", async () => {
    const owner = mountOwner()
    const first = await owner.spawn(owner.main)
    const image = owner.admit(first.payload!, THREAD_IMAGE)
    const thread = new OwnerRequestLane(image.area, owner.doorbell)
    const { payload } = await owner.spawn(thread)
    expect(payload).toMatchObject({
      mainImage: MAIN_IMAGE,
      creator: THREAD_IMAGE,
      pid: owner.child.pid,
      tid: 3,
    })
  })

  test("a failed launch drops its reservation, so the thread ids it held return", async () => {
    const owner = mountOwner()
    for (let index = 0; index < MAX_PROCESS_THREADS; index++) {
      const { id, payload } = await owner.spawn(owner.main)
      owner.service.handle({ type: OwnerControlType.THREAD_FAILED, ticket: payload!.ticket })
      expect(await owner.result(owner.main, id)).toBe(-ProcessErrno.AGAIN)
    }
    const { payload } = await owner.spawn(owner.main)
    expect(payload).toBeDefined()
  })

  test("a process with a live thread forks from none of its images", async () => {
    const owner = mountOwner()
    const { id: spawned, payload } = await owner.spawn(owner.main)
    const image = owner.admit(payload!, THREAD_IMAGE)
    owner.service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
    expect(await owner.result(owner.main, spawned)).toBe(payload!.tid)
    const thread = new OwnerRequestLane(image.area, owner.doorbell)
    for (const lane of [owner.main, thread]) {
      const id = lane.publishFixed(writeOwnerForkReserveFixed(lane.scratch), false)
      expect(await owner.result(lane, id)).toBe(-ENOSYS)
    }
  })

  test("a ticket binds only into the process that reserved it", async () => {
    const owner = mountOwner()
    const { id, payload } = await owner.spawn(owner.main)
    const image = owner.admit(payload!, THREAD_IMAGE, OTHER_MAIN_IMAGE)
    expect(image.permit()).toBe(PermitState.REVOKED)
    expect(await owner.result(owner.main, id)).toBe(-ProcessErrno.AGAIN)
  })

  test("an image that retires before its start report answers EAGAIN", async () => {
    const owner = mountOwner()
    const { id, payload } = await owner.spawn(owner.main)
    owner.admit(payload!, THREAD_IMAGE)
    owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
    expect(await owner.result(owner.main, id)).toBe(-ProcessErrno.AGAIN)
  })

  test("a caller that retires mid-spawn settles: its spawn answers ESRCH", async () => {
    const owner = mountOwner()
    const { id } = await owner.spawn(owner.main)
    owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: MAIN_IMAGE })
    await waitUntil(() => owner.settled(MAIN_IMAGE))
    expect(owner.main.result(id)).toBe(-ProcessErrno.SRCH)
  })
})

const sigset = (...signals: number[]) =>
  signals.reduce((bits, signal) => bits | (1n << BigInt(signal - 1)), 0n)
/** A `how` that is none of block, unblock and set. */
const UNKNOWN_HOW = SignalMaskHow.SETMASK + 5
const SECOND_THREAD_IMAGE = THREAD_IMAGE + 1
const MEMBER_IMAGE = 4
const MEMBER_THREAD_IMAGE = 20
/** Process rows for the spawn cases: every spawned child keeps its row for the whole test. */
const SPAWN_CAPACITY = 24

/** `signal_mask` on `lane` as its image's Worker sends it; `previous` when it succeeds. */
async function maskRequest(
  owner: ReturnType<typeof mountOwner>,
  lane: OwnerRequestLane,
  how: number,
  set?: bigint,
) {
  const id = lane.publish(encodeOwnerSignalMask(how, set))
  const result = await owner.result(lane, id)
  if (result !== 0) return { result }
  return { result, previous: maskReply(lane, id) }
}

function maskReply(lane: OwnerRequestLane, id: number): bigint {
  const reply = lane.reply(id)
  return new DataView(reply.buffer, reply.byteOffset, 8).getBigUint64(0, true)
}

/** The mask `lane`'s image reports, read with a null set. */
async function maskOf(owner: ReturnType<typeof mountOwner>, lane: OwnerRequestLane) {
  return (await maskRequest(owner, lane, SignalMaskHow.BLOCK)).previous
}

/** Spawn a thread from `creator`, bind it as image `key` and let it enter; returns its lane. */
async function startedThread(
  owner: ReturnType<typeof mountOwner>,
  creator: OwnerRequestLane,
  key: number,
) {
  const { id, payload } = await owner.spawn(creator)
  const image = owner.admit(payload!, key)
  owner.service.handle({ type: OwnerControlType.THREAD_READY, key })
  expect(await owner.result(creator, id)).toBe(payload!.tid)
  return new OwnerRequestLane(image.area, owner.doorbell)
}

/**
 * The mask a process child spawned from `lane` starts with. The owner seeds the child's row before
 * it asks the page to launch it. `exactDescriptors` and `signalMask` are what libc's
 * posix_spawn sends; an explicit-fd spawn sends neither.
 */
async function spawnedChildMask(
  owner: ReturnType<typeof mountOwner>,
  lane: OwnerRequestLane,
  request: { readonly exactDescriptors?: boolean; readonly signalMask?: bigint } = {},
) {
  const launched = () =>
    owner.pages.flatMap((message) =>
      message.type === OwnerPageType.LAUNCH && message.payload.kind === "spawn"
        ? [message.payload]
        : [],
    )
  const before = launched().length
  const id = lane.publish(
    encodeOwnerRequest({
      executable: "/bin/child",
      argv: ["child"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
      ...request,
    }),
  )
  await waitUntil(() => launched().length > before || lane.result(id) !== undefined)
  const payload = launched()[before]
  if (!payload) throw new Error(`spawn refused: ${lane.result(id)}`)
  return signalMask(workerProcessState(payload.transport).signals.signalState)
}

// A shared secondary of a process row has its own signal mask. It starts as its creator's mask at
// `thread-spawn`, the thread alone changes it, and it never changes which signals the process takes
// or where. A shared secondary of an own-memory member keeps the member's fixed mask instead.
describe("a secondary thread's own signal mask", () => {
  test("a thread starts with its creator's mask and changes only its own", async () => {
    const owner = mountOwner()
    const processMask = () => signalMask(directoryState(owner.child).signals.signalState)
    for (const base of [0n, sigset(Signal.SIGPIPE)]) {
      expect(await maskRequest(owner, owner.main, SignalMaskHow.SETMASK, base)).toMatchObject({
        result: 0,
      })
      const thread = await startedThread(owner, owner.main, THREAD_IMAGE + Number(base > 0n) * 2)
      expect(await maskOf(owner, thread)).toBe(base)

      // The thread's changes stay in the thread.
      expect(await maskRequest(owner, thread, SignalMaskHow.SETMASK, 0n)).toEqual({
        result: 0,
        previous: base,
      })
      expect(await maskRequest(owner, thread, SignalMaskHow.BLOCK, sigset(Signal.SIGUSR1))).toEqual(
        {
          result: 0,
          previous: 0n,
        },
      )
      expect(await maskOf(owner, thread)).toBe(sigset(Signal.SIGUSR1))
      expect(processMask()).toBe(base)
      expect(await maskOf(owner, owner.main)).toBe(base)

      // Main's later changes stay in main.
      expect(
        await maskRequest(owner, owner.main, SignalMaskHow.BLOCK, sigset(Signal.SIGUSR2)),
      ).toEqual({ result: 0, previous: base })
      expect(await maskOf(owner, thread)).toBe(sigset(Signal.SIGUSR1))
      expect(await maskRequest(owner, owner.main, SignalMaskHow.SETMASK, base)).toMatchObject({
        result: 0,
      })
    }
  })

  test("a nested thread starts with the mask of the thread that created it", async () => {
    const owner = mountOwner()
    const base = sigset(Signal.SIGPIPE)
    await maskRequest(owner, owner.main, SignalMaskHow.SETMASK, base)
    const first = await startedThread(owner, owner.main, THREAD_IMAGE)
    await maskRequest(owner, first, SignalMaskHow.BLOCK, sigset(Signal.SIGUSR1))
    await maskRequest(owner, owner.main, SignalMaskHow.BLOCK, sigset(Signal.SIGUSR2))

    const nested = await startedThread(owner, first, SECOND_THREAD_IMAGE)
    expect(await maskOf(owner, nested)).toBe(sigset(Signal.SIGPIPE, Signal.SIGUSR1))
    await maskRequest(owner, nested, SignalMaskHow.SETMASK, 0n)
    expect(await maskOf(owner, first)).toBe(sigset(Signal.SIGPIPE, Signal.SIGUSR1))
    expect(await maskOf(owner, owner.main)).toBe(sigset(Signal.SIGPIPE, Signal.SIGUSR2))
  })

  test("a thread's mask keeps the sigprocmask rules: unmaskable signals and unknown how", async () => {
    const owner = mountOwner()
    const thread = await startedThread(owner, owner.main, THREAD_IMAGE)
    const asked = sigset(Signal.SIGKILL, Signal.SIGSTOP, Signal.SIGTERM)
    expect(await maskRequest(owner, thread, SignalMaskHow.BLOCK, asked)).toEqual({
      result: 0,
      previous: 0n,
    })
    expect(await maskOf(owner, thread)).toBe(sigset(Signal.SIGTERM))
    expect(await maskRequest(owner, thread, SignalMaskHow.SETMASK, asked)).toEqual({
      result: 0,
      previous: sigset(Signal.SIGTERM),
    })
    expect(await maskRequest(owner, thread, UNKNOWN_HOW, sigset(Signal.SIGUSR1))).toEqual({
      result: -ProcessErrno.INVAL,
    })
    // A null set only reads, whatever `how` is.
    expect(await maskRequest(owner, thread, UNKNOWN_HOW)).toEqual({
      result: 0,
      previous: sigset(Signal.SIGTERM),
    })
    expect(await maskRequest(owner, thread, SignalMaskHow.UNBLOCK, asked)).toEqual({
      result: 0,
      previous: sigset(Signal.SIGTERM),
    })
    expect(await maskOf(owner, thread)).toBe(0n)
  })

  test("unblocking in a thread delivers nothing: a signal main blocks stays pending for main", async () => {
    const owner = mountOwner()
    const usr1 = sigset(Signal.SIGUSR1)
    await maskRequest(owner, owner.main, SignalMaskHow.BLOCK, usr1)
    const thread = await startedThread(owner, owner.main, THREAD_IMAGE)
    const row = directoryState(owner.child)
    requestSignal(row.signals, Signal.SIGUSR1)
    expect(await maskRequest(owner, thread, SignalMaskHow.UNBLOCK, usr1)).toEqual({
      result: 0,
      previous: usr1,
    })
    expect(await maskRequest(owner, thread, SignalMaskHow.SETMASK, 0n)).toEqual({
      result: 0,
      previous: 0n,
    })
    // The default action of SIGUSR1 ends the process once main unblocks it, not before.
    const pendingBlocked = SIGNAL_BLOCKED | SIGNAL_PENDING
    expect(controlLoad(row.signals.signalState, Signal.SIGUSR1) & pendingBlocked).toBe(
      pendingBlocked,
    )
    expect(readOutcome(row.signals.outcome)).toBeNull()
  })

  test("a thread's mask request never waits for another process's caller-fatal cleanup", async () => {
    const owner = mountOwner({ acknowledgeSignals: true })
    const thread = await startedThread(owner, owner.main, THREAD_IMAGE)
    // An unrelated process owns a caller-fatal job and has died: the next root sweep closes the
    // job, kills its member and waits for the page to acknowledge that kill.
    const ids = new ProcessIdentityAllocator(owner.leader.identity)
    const job = ids.job()
    const member = reserveDirectoryProcess(
      owner.other,
      ids.pid(),
      owner.other.pid,
      job,
      owner.other.pid,
      undefined,
      true,
      JobLifetime.CALLER_FATAL,
    )
    const lifetime = directoryJob(owner.leader.directory, directoryState(member).jobSlot).lifetime
    claimOutcome(directoryState(owner.other).signals.outcome, {
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGKILL,
    })
    const notices = () =>
      owner.pages.filter((message) => message.type === OwnerPageType.SIGNAL_NOTICE)

    for (const [how, set] of [
      [SignalMaskHow.BLOCK, undefined],
      [SignalMaskHow.SETMASK, sigset(Signal.SIGUSR1)],
    ] as const) {
      const id = thread.publish(encodeOwnerSignalMask(how, set))
      await waitUntil(() => thread.result(id) !== undefined || notices().length > 0)
      expect(notices()).toEqual([])
      expect(thread.result(id)).toBe(0)
    }
    expect(await maskOf(owner, thread)).toBe(sigset(Signal.SIGUSR1))
    expect(controlLoad(lifetime)).toBe(JobLifetimeWord.CALLER_FATAL)
    expect(readOutcome(directoryState(member).signals.outcome)).toBeNull()

    // Main's mask change still sweeps first and answers after the page acknowledges the kill.
    const id = owner.main.publish(
      encodeOwnerSignalMask(SignalMaskHow.BLOCK, sigset(Signal.SIGUSR2)),
    )
    await waitUntil(() => notices().length > 0)
    expect(controlLoad(lifetime)).toBe(JobLifetimeWord.CLOSING)
    expect(readOutcome(directoryState(member).signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGKILL,
    })
    const notice = notices()[0]!
    if (notice.type !== OwnerPageType.SIGNAL_NOTICE || notice.ack === undefined)
      throw new Error("the sweep's kill notice carries no acknowledgement id")
    expect(notice.fatalPids).toEqual([member.pid])
    expect(owner.main.result(id)).toBeUndefined()
    owner.service.handle({ type: OwnerControlType.SIGNAL_ACK, id: notice.ack, ok: true })
    expect(await owner.result(owner.main, id)).toBe(0)
    expect(maskReply(owner.main, id)).toBe(0n)
  })

  test("a spawned child takes an explicit mask first, then its caller's own mask", async () => {
    const owner = mountOwner({ capacity: SPAWN_CAPACITY })
    await maskRequest(owner, owner.main, SignalMaskHow.SETMASK, sigset(Signal.SIGUSR2))
    const thread = await startedThread(owner, owner.main, THREAD_IMAGE)
    await maskRequest(owner, thread, SignalMaskHow.SETMASK, sigset(Signal.SIGTERM))
    expect(signalMask(directoryState(owner.child).signals.signalState)).toBe(sigset(Signal.SIGUSR2))
    for (const exactDescriptors of [false, true]) {
      const descriptors = exactDescriptors ? { exactDescriptors } : {}
      expect(await spawnedChildMask(owner, thread, descriptors)).toBe(sigset(Signal.SIGTERM))
      // An explicit mask wins, including an empty one.
      expect(await spawnedChildMask(owner, thread, { ...descriptors, signalMask: 0n })).toBe(0n)
      expect(
        await spawnedChildMask(owner, thread, {
          ...descriptors,
          signalMask: sigset(Signal.SIGHUP, Signal.SIGKILL),
        }),
      ).toBe(sigset(Signal.SIGHUP))
      // The main image still passes the process mask.
      expect(await spawnedChildMask(owner, owner.main, descriptors)).toBe(sigset(Signal.SIGUSR2))
    }
    // An empty own mask is still the thread's own: its default child starts empty, not with main's.
    await maskRequest(owner, thread, SignalMaskHow.SETMASK, 0n)
    for (const exactDescriptors of [false, true]) {
      const descriptors = exactDescriptors ? { exactDescriptors } : {}
      expect(await spawnedChildMask(owner, thread, descriptors)).toBe(0n)
    }
  })

  test("a typed member's shared secondary keeps the member's fixed mask and leader inheritance", async () => {
    const owner = mountOwner({ capacity: SPAWN_CAPACITY })
    const leaderMask = sigset(Signal.SIGPIPE)
    await maskRequest(owner, owner.main, SignalMaskHow.SETMASK, leaderMask)
    const memberLane = owner.register(
      MEMBER_IMAGE,
      reserveOwnerChild(owner.child, { processKind: "thread" }),
    )
    const thread = await startedThread(owner, memberLane, MEMBER_THREAD_IMAGE)
    for (const lane of [memberLane, thread]) {
      expect(await maskOf(owner, lane)).toBe(CATCHABLE_SIGNALS_MASK)
      expect(await maskRequest(owner, lane, SignalMaskHow.BLOCK, sigset(Signal.SIGUSR1))).toEqual({
        result: 0,
        previous: CATCHABLE_SIGNALS_MASK,
      })
      for (const how of [SignalMaskHow.UNBLOCK, SignalMaskHow.SETMASK])
        expect(await maskRequest(owner, lane, how, sigset(Signal.SIGUSR1))).toEqual({
          result: -ProcessErrno.INVAL,
        })
      expect(await maskOf(owner, lane)).toBe(CATCHABLE_SIGNALS_MASK)
      // A process child of the member, or of its thread, starts with the logical leader's mask.
      for (const exactDescriptors of [false, true]) {
        const descriptors = exactDescriptors ? { exactDescriptors } : {}
        expect(await spawnedChildMask(owner, lane, descriptors)).toBe(leaderMask)
        expect(await spawnedChildMask(owner, lane, { ...descriptors, signalMask: 0n })).toBe(0n)
      }
    }
    expect(signalMask(directoryState(owner.child).signals.signalState)).toBe(leaderMask)
  })
})

/** A page's process owner host over the real owner, with one child's main image registered. */
async function pageOwner(launchThread?: (payload: ThreadLaunchPayload) => void) {
  const worker = new InProcessOwnerWorker()
  const host = ownerHostOver(worker, launchThread ? { launchThread } : {})
  cleanup.push(() => host.dispose())
  const leader = createWorkerProcessTransport({ capacity: 8 })
  leader.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const root = host.registerRoot(leader, createTestVfsIdentity())
  // Any control request starts the owner Worker, which then holds the page's doorbell; its
  // answer does not matter here.
  await host.signalPid(root, leader.pid, 0).catch(() => {})
  const child = reserveOwnerChild(leader)
  const area = allocateOwnerRequestArea()
  worker.handle({
    type: OwnerControlType.IMAGE,
    key: MAIN_IMAGE,
    root,
    directory: child.directory,
    slot: child.slot,
    pid: child.pid,
    generation: controlLoad(directoryState(child).imageAdmission, 0),
    contextKey: CALLER.contextKey,
    caller: CALLER,
    lane: area.lane,
    body: area.body,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  return { worker, host, lane: new OwnerRequestLane(area, worker.doorbell) }
}

async function answer(lane: OwnerRequestLane, id: number) {
  await waitUntil(() => lane.result(id) !== undefined)
  return lane.result(id)
}

describe("page thread-spawn replies", () => {
  test("a page that launches no threads fails the spawn with EAGAIN", async () => {
    const { lane } = await pageOwner()
    const id = lane.publish(encodeOwnerThreadSpawn(START_ARG))
    expect(await answer(lane, id)).toBe(-ProcessErrno.AGAIN)
  })

  test("the page's start report answers the caller with the thread id", async () => {
    const launched: ThreadLaunchPayload[] = []
    const { worker, host, lane } = await pageOwner((payload) => launched.push(payload))
    const id = lane.publish(encodeOwnerThreadSpawn(START_ARG))
    await waitUntil(() => launched.length > 0)
    const area = allocateOwnerRequestArea()
    worker.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: THREAD_IMAGE,
      mainImage: launched[0]!.mainImage,
      ticket: launched[0]!.ticket,
      lane: area.lane,
      body: area.body,
      parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    })
    host.threadReady(THREAD_IMAGE)
    expect(await answer(lane, id)).toBe(launched[0]!.tid)
  })
})

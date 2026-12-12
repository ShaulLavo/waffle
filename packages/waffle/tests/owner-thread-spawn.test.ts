import { afterEach, describe, expect, test } from "bun:test"
import { receiveMessageOnPort, type MessagePort as NodePort } from "node:worker_threads"
import { controlLoad } from "../core/control/cells.ts"
import { ENOSYS } from "../core/control/errno.ts"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.ts"
import { directoryState } from "../proc/directory.ts"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.ts"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import {
  decodeOwnerRequestFrame,
  OwnerRequestKind,
  writeOwnerForkReserveFixed,
} from "../proc/owner/request-codec.ts"
import { ProcessOwnerService } from "../proc/owner/service.ts"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.ts"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts"
import { PipePublicationRegistry } from "../proc/pipe/registry.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"
import { createWorkerProcessTransport } from "../proc/worker-client.ts"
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
function mountOwner() {
  const { doorbell, leader, pages, service } = mountOwnerRoot(
    { key: ROOT_KEY, contextKey: CALLER.contextKey },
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
  return { service, child, main, doorbell, launches, settled, spawn, admit, result }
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

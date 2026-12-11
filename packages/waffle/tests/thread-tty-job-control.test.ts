import { afterEach, expect, test } from "bun:test"
import { controlLoad } from "../core/control/cells.ts"
import { EINTR, EIO } from "../core/control/errno.ts"
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts"
import { controlStore } from "../proc/control.ts"
import { directoryState } from "../proc/directory.ts"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.ts"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.ts"
import { encodeOwnerSetpgid } from "../proc/owner/request-codec.ts"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.ts"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.ts"
import type { OwnerRoot } from "../proc/owner/spawn.ts"
import { PipePublicationRegistry } from "../proc/pipe/registry.ts"
import { SignalDisposition, takeSignal } from "../proc/signals.ts"
import {
  decodeTtyEndpointReply,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenCtty,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
} from "../proc/tty/endpoint.ts"
import {
  decodeTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TermiosLFlag,
  TtyIoctl,
  TtyOpenFlag,
} from "../proc/tty/table.ts"
import { Signal } from "../proc/types.ts"
import { createWorkerProcessTransport } from "../proc/worker-client.ts"
import { reserveOwnerChild } from "./owner-harness.ts"

// A session leader whose terminal is its controlling terminal, with its own group in the
// foreground, and a child in a process group of its own: a background job that is not orphaned,
// since its parent is in another group of the session. The child has a main image and a thread
// image admitted into its epoch. The thread takes no catchable signal, so it counts SIGTTIN and
// SIGTTOU as blocked whatever their dispositions: its background read fails with EIO and its
// background write goes through, as on Linux for a thread that blocks them. The main image's
// handlers run, so its read and write fail with EINTR.

const ROOT_KEY = 1
const LEADER_IMAGE = 1
const MAIN_IMAGE = 2
const THREAD_IMAGE = 3
const WAIT_CAP_MS = 5000
const POLL_MS = 2
const READ_BYTES = 16
const EMPTY = new Uint8Array(0)
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + WAIT_CAP_MS
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("timed out waiting for the owner")
    await Bun.sleep(POLL_MS)
  }
}

/** A frame's result and reply, once the owner answered it on `lane`. */
async function send(lane: OwnerRequestLane, frame: Uint8Array) {
  const id = lane.publish(frame)
  await waitUntil(() => lane.result(id) !== undefined)
  return { res: lane.result(id)!, payload: lane.reply(id) }
}

/**
 * The owner, the session leader's image, and the child's main and thread images. The thread binds
 * the reservation main's `thread-spawn` holds and reports its start, as a launched thread does.
 */
async function mountOwner() {
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const leader = createWorkerProcessTransport({ capacity: 8 })
  const pipes = new PipePublicationRegistry()
  pipes.registerProcess(leader.pid)
  const pages: OwnerPageMessage[] = []
  const service = new ProcessOwnerService({ postMessage: (message) => pages.push(message) })
  cleanup.push(() => service.stop())
  service.handle({ type: OwnerControlType.DOORBELL, doorbell })
  service.handle({
    type: OwnerControlType.ROOT,
    key: ROOT_KEY,
    directory: leader.directory,
    slot: leader.slot,
    pid: leader.pid,
    contextKey: 0,
    identity: leader.identity,
    pipeRegistry: pipes.handle(),
    vfsAllocator: new SharedArrayBuffer(8),
  })
  const register = (key: number, process: typeof leader, parkLane?: SharedArrayBuffer) => {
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
      ...(parkLane ? { parkLane } : {}),
    })
    return new OwnerRequestLane(area, doorbell)
  }
  const child = reserveOwnerChild(leader)
  const leaderLane = register(LEADER_IMAGE, leader)
  const main = register(MAIN_IMAGE, child, new SharedArrayBuffer(PARK_LANE_BYTES))
  const launch = () => pages.find((message) => message.type === OwnerPageType.THREAD_LAUNCH)
  const spawn = main.publish(encodeOwnerThreadSpawn(0))
  await waitUntil(() => launch() !== undefined)
  const launched = launch()
  if (launched?.type !== OwnerPageType.THREAD_LAUNCH) throw new Error("the owner launched no thread")
  const threadArea = allocateOwnerRequestArea()
  service.handle({
    type: OwnerControlType.ADMIT_THREAD,
    key: THREAD_IMAGE,
    mainImage: MAIN_IMAGE,
    ticket: launched.payload.ticket,
    lane: threadArea.lane,
    body: threadArea.body,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  service.handle({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
  await waitUntil(() => main.result(spawn) !== undefined)
  expect(main.result(spawn)).toBeGreaterThan(0)
  const thread = new OwnerRequestLane(threadArea, doorbell)
  const root = (service as unknown as { roots: Map<number, OwnerRoot> }).roots.get(ROOT_KEY)!
  return { leader, leaderLane, child, main, thread, root }
}

/**
 * The leader opens a pty with TOSTOP set whose slave becomes the session's controlling terminal;
 * the child inherits it, as a spawn in the session does, and moves to a group of its own. Returns
 * the child's `/dev/tty` endpoint.
 */
async function backgroundChildCtty(owner: Awaited<ReturnType<typeof mountOwner>>): Promise<number> {
  const { leader, leaderLane, child, main, root } = owner
  const master = decodeTtyEndpointReply((await send(leaderLane, encodeOwnerTtyOpenpt(0))).payload)
  const unlock = encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
  expect((await send(leaderLane, unlock)).res).toBe(0)
  const slaveOpen = await send(leaderLane, encodeOwnerTtyOpenPeer(master.endpointId, 0))
  expect(slaveOpen.res).toBe(0)
  const slave = decodeTtyEndpointReply(slaveOpen.payload).endpointId
  const got = await send(leaderLane, encodeOwnerTtyIoctl(slave, TtyIoctl.TCGETS, 0, EMPTY))
  const termios = decodeTermios(got.payload)
  const tostop = new Uint8Array(TERMIOS_BYTES)
  encodeTermios({ ...termios, lflag: termios.lflag | TermiosLFlag.TOSTOP }, tostop)
  const setTermios = encodeOwnerTtyIoctl(slave, TtyIoctl.TCSETS, 0, tostop)
  expect((await send(leaderLane, setTermios)).res).toBe(0)
  const childPid = directoryState(child).processIdentity.pid
  root.ttys.onSpawnProcess(directoryState(leader).processIdentity.pid, childPid, false)
  expect((await send(leaderLane, encodeOwnerSetpgid(childPid, childPid))).res).toBe(0)
  const ctty = await send(main, encodeOwnerTtyOpenCtty(TtyOpenFlag.NOCTTY))
  expect(ctty.res).toBe(0)
  return decodeTtyEndpointReply(ctty.payload).endpointId
}

test("a background thread's terminal read fails with EIO while its process handles SIGTTIN", async () => {
  const owner = await mountOwner()
  const tty = await backgroundChildCtty(owner)
  const signals = directoryState(owner.child).signals
  controlStore(signals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE)

  // The handler runs on the main image only: the thread counts SIGTTIN as blocked.
  const read = encodeOwnerTtyRead(tty, READ_BYTES, false)
  expect((await send(owner.thread, read)).res).toBe(-EIO)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(0)

  // The main image's read signals its group, and fails with EINTR for the handler.
  expect((await send(owner.main, read)).res).toBe(-EINTR)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(Signal.SIGTTIN)
})

test("a background thread's terminal write goes through under TOSTOP while its process handles SIGTTOU", async () => {
  const owner = await mountOwner()
  const tty = await backgroundChildCtty(owner)
  const signals = directoryState(owner.child).signals
  controlStore(signals.signalState, Signal.SIGTTOU, SignalDisposition.HANDLE)

  const write = encodeOwnerTtyWrite(tty, new TextEncoder().encode("x"), false)
  expect((await send(owner.thread, write)).res).toBe(1)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(0)

  expect((await send(owner.main, write)).res).toBe(-EINTR)
  expect(takeSignal(signals.signalState, signals.interrupt)).toBe(Signal.SIGTTOU)
})

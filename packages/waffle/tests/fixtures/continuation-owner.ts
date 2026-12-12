import { expect } from "bun:test"
import {
  PARK_LANE_BYTES,
  ParkLaneWord,
  PermitState,
  parkLaneStopAck,
} from "../../core/control/park-lane.js"
import { controlLoad } from "../../proc/control.js"
import {
  directoryState,
  findDirectoryProcess,
  releaseDirectoryStampUnit,
} from "../../proc/directory.js"
import { RunState } from "../../proc/directory/admission.js"
import type { ContinuationPage, RestoreImage } from "../../proc/owner/continuation.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_SEQ,
  OwnerRequestLane,
} from "../../proc/owner/lane.js"
import { OwnerControlType } from "../../proc/owner/message-types.js"
import {
  encodeOwnerRequest,
  OwnerRequestKind,
  writeContinuationFinish,
  type OwnerRequestBody,
} from "../../proc/owner/request-codec.js"
import type { OwnerLaunchTransport } from "../../proc/owner/spawn.js"
import { jobStopToken } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { ProcfsSource } from "../../vfs/kernel/procfs-source.js"
import { IdentityCounter } from "../../vfs/transport/lane-layout.js"
import { ROOT_CALLER } from "../../vfs/types.js"
import { createKernelEnv, type KernelEnv } from "../helpers/authority-kernel-env.js"
import { reserveOwnerChild } from "../owner-harness.js"
import { mountOwnerRoot } from "./owner-root.js"
import { eventually } from "./relay-lanes.js"

const ROOT = 1
const FIRST_CHILD_CONTEXT = 100
const FIRST_RESTORE_KEY = 40

export const continuationBody: OwnerRequestBody = {
  executable: "/sh",
  argv: ["sh"],
  env: {},
  job: 1,
  cwd: "/",
  exactDescriptors: true,
  fds: [],
  resources: [],
  bindings: [],
  launchData: false,
}

function image(key: number): RestoreImage {
  return {
    ...allocateOwnerRequestArea(),
    key,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    vfsLaneId: key,
  }
}

export function permit(registration: RestoreImage) {
  return Atomics.load(new Int32Array(registration.parkLane), ParkLaneWord.PERMIT)
}

type Reservation = Parameters<ContinuationPage["begin"]>[0]

function ticket(reservation: Reservation, fail: (error: unknown) => void, key: number) {
  const child = image(key)
  const restores = Promise.withResolvers<() => void>()
  const rollbacks: unknown[] = []
  const adoptions: number[] = []
  return {
    reservation,
    child,
    fail,
    failed: false,
    ready: restores.promise,
    restores,
    rollbacks,
    adoptions,
    transport: undefined as OwnerLaunchTransport | undefined,
  }
}

function pageFor(env: KernelEnv) {
  const tickets: ReturnType<typeof ticket>[] = []
  const errors: unknown[] = []
  const deadlines: { expire(): void; cancelled: boolean }[] = []
  const hooks: {
    prepare?: () => Promise<void>
    rollback?: () => Promise<void>
    onFailureCheck?: () => void
  } = {}
  const continuation: ContinuationPage = {
    armDeadline(expire) {
      const timer = { expire, cancelled: false }
      deadlines.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    begin(reservation, fail) {
      const entry = ticket(reservation, fail, FIRST_RESTORE_KEY + tickets.length)
      tickets.push(entry)
      return {
        async prepare(transport) {
          entry.transport = transport
          await hooks.prepare?.()
          return entry.child
        },
        restore(ready) {
          entry.restores.resolve(ready)
        },
        failed() {
          hooks.onFailureCheck?.()
          return entry.failed
        },
        async rollback(reason) {
          entry.rollbacks.push(reason)
          await hooks.rollback?.()
        },
        adopt(stamp) {
          entry.adoptions.push(stamp.pid)
          env.processTable.publishProcess(reservation.contextKey)
          releaseDirectoryStampUnit(stamp)
        },
      }
    },
  }
  return { tickets, errors, deadlines, continuation, hooks }
}

export function reserve(lane: OwnerRequestLane, body = continuationBody) {
  return lane.publish(encodeOwnerRequest(body, OwnerRequestKind.CONTINUATION_RESERVE))
}

export function finish(lane: OwnerRequestLane, id: number, errno = 0) {
  return lane.publishFixed(writeContinuationFinish(lane.scratch, lane.scratchView, id, errno), true)
}

export async function result(lane: OwnerRequestLane, id: number) {
  await eventually(() => lane.result(id) !== undefined, true)
  return lane.result(id)
}

export async function continuationOwner(
  cleanup: (() => Promise<void>)[],
  options: {
    env?: KernelEnv
    disabled?: boolean
    contextKey?: number
    body?: OwnerRequestBody
  } = {},
) {
  const env = options.env ?? (await createKernelEnv())
  const page = pageFor(env)
  const stops: (() => void)[] = []
  const contextKey = options.contextKey ?? ROOT
  const owner = mountOwnerRoot({ key: ROOT, contextKey }, stops, {
    continuation: options.disabled ? undefined : page.continuation,
    reportError: (error) => page.errors.push(error),
  })
  const { leader, service, doorbell, pages } = owner
  const { directory } = leader
  const procfs = new ProcfsSource(env.processTable)
  cleanup.push(async () => {
    service.handle({ type: OwnerControlType.KERNEL_STOPPED })
    for (const stop of stops) stop()
    procfs.clear()
    if (!options.env) await env.dispose()
  })
  await procfs.setDirectory(ROOT, directory)
  Atomics.store(
    new Int32Array(owner.vfsAllocator),
    IdentityCounter.NEXT_CONTEXT,
    FIRST_CHILD_CONTEXT,
  )
  const authority = await env.attachAuthority()
  service.handle({
    type: OwnerControlType.KERNEL,
    lane: authority.sab,
    epoch: env.supervisor.ownerEpoch,
  })
  let nextKey = ROOT
  function register(transport = leader, context = contextKey) {
    const caller = { ...ROOT_CALLER, contextKey: context }
    if (!env.processTable.getProcess(context)) env.attachGuest(caller)
    const registration = image(nextKey++)
    service.handle({
      type: OwnerControlType.IMAGE,
      ...registration,
      root: ROOT,
      directory,
      slot: transport.slot,
      pid: transport.pid,
      generation: transport.generation,
      contextKey: context,
      caller,
    })
    expect(permit(registration)).toBe(PermitState.GRANTED)
    const lane = new OwnerRequestLane(registration, doorbell)
    return { registration, transport, lane, row: directoryState(transport) }
  }
  const main = register()
  const another = () => {
    const transport = reserveOwnerChild(leader)
    releaseDirectoryStampUnit(transport)
    return register(transport, contextKey + nextKey)
  }
  const stage = async (parent = main) => {
    const id = reserve(parent.lane, options.body)
    expect(await result(parent.lane, id)).toBe(0)
    return page.tickets.find(
      (entry) =>
        entry.reservation.sourceImage === parent.registration.key && entry.reservation.id === id,
    )!
  }
  const restoring = async (parent = main) => {
    const attempt = await stage(parent)
    const id = finish(parent.lane, attempt.reservation.id)
    const ready = await attempt.ready
    return { attempt, ready, id }
  }
  const signal = (signal: number, pid = leader.pid) => {
    service.handle({
      type: OwnerControlType.SIGNAL_PID,
      root: ROOT,
      id: pages.length + 1,
      pid,
      signal,
    })
    return pages.at(-1)
  }
  const stop = async (ack = true) => {
    signal(Signal.SIGSTOP)
    expect(controlLoad(main.row.runState)).toBe(RunState.SLEEPING)
    if (!ack) return
    const token = jobStopToken(controlLoad(main.row.signals.jobStop))
    Atomics.store(parkLaneStopAck(main.registration.parkLane), 0, token)
    const words = new Int32Array(doorbell)
    Atomics.add(words, OWNER_DOORBELL_SEQ, 1)
    Atomics.notify(words, OWNER_DOORBELL_SEQ)
    await eventually(() => controlLoad(main.row.runState), RunState.STOPPED)
  }
  const lookup = (pid: number) => findDirectoryProcess(leader, pid)
  return {
    ...owner,
    ...page,
    rootKey: ROOT,
    env,
    main,
    another,
    stage,
    restoring,
    signal,
    stop,
    lookup,
    procfs,
  }
}

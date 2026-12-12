import { parentPort, workerData } from "node:worker_threads"
import { createJobStopController } from "../../browser/worker/job-stop.js"
import { EIO } from "../../core/control/errno.js"
import { ParkLaneWord, PermitState, parkLaneStopAck } from "../../core/control/park-lane.js"
import { SignalDispatchKind } from "../../core/control/signal-restart.js"
import { runContinuationFinish, runContinuationReserve } from "../../proc/client-fork.js"
import { controlLoad, isOwnerFaulted } from "../../proc/control.js"
import { directoryState } from "../../proc/directory.js"
import { epochAdmits } from "../../proc/directory/arbiter.js"
import { OwnerRequestLane } from "../../proc/owner/lane.js"
import type { RestoreImage } from "../../proc/owner/continuation.js"
import type { OwnerRequestBody } from "../../proc/owner/request-codec.js"
import { takeSignal } from "../../proc/signals.js"
import { ProcessErrno, ProcessError } from "../../proc/types.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"

export interface ParentInput {
  transport: WorkerProcessTransport
  registration: RestoreImage
  doorbell: SharedArrayBuffer
  fault: SharedArrayBuffer
  request: OwnerRequestBody
  checks: Int32Array
}

const input: ParentInput = workerData
const { transport, registration, doorbell, fault, checks } = input
const { parkLane } = registration
const lane = new OwnerRequestLane(registration, doorbell)
const row = directoryState(transport)
const park = new Int32Array(parkLane, ParkLaneWord.PARK, 1)
const checkAlive = () => {
  if (isOwnerFaulted(fault)) throw new ProcessError(EIO, "process owner lost")
  if (!epochAdmits(row.signals.arbiter, row.imageAdmission, transport.generation))
    throw new ProcessError(ProcessErrno.SRCH, "parent died")
}
const stop = createJobStopController(
  doorbell,
  () => Atomics.load(new Int32Array(parkLane), ParkLaneWord.PERMIT) === PermitState.GRANTED,
  checkAlive,
)
stop.bind(row.signals.jobStop, parkLaneStopAck(parkLane), row.wake, park)
let descriptions = 0
let attachments = 0
let dispatches = 0
const ctx = {
  transport,
  wake: row.wake,
  park,
  lane,
  owner: {
    ...registration,
    doorbell,
    fault,
    attachments: {
      postMessage() {
        attachments++
      },
    },
  },
  admission: row.imageAdmission,
  checkImage() {
    if (controlLoad(row.imageAdmission) !== transport.generation) throw new Error("retired image")
  },
  checkAlive,
  parkIfStopped() {
    Atomics.add(checks, 0, 1)
    stop.parkWhileStopped()
  },
  postMessage() {
    throw new Error("unexpected parent message")
  },
}
const describe = () => {
  descriptions++
  return {
    request: { ...input.request, launchData: true },
    attachment: { entries: [], data: { descriptions } },
  }
}
const dispatcher = {
  dispatchAfterEffect() {
    dispatches++
  },
  dispatchPendingSignals() {
    dispatches++
    const signal = takeSignal(row.signals.signalState, row.signals.interrupt)
    return {
      kind: SignalDispatchKind.dispatched,
      handlersRun: Number(signal !== 0),
      allRestart: false,
    }
  },
}
try {
  const id = runContinuationReserve(ctx, describe, dispatcher)
  const result = id > 0 ? runContinuationFinish(ctx, id, 0) : id
  parentPort!.postMessage({ result, descriptions, attachments, dispatches })
} catch (error) {
  if (!(error instanceof ProcessError)) throw error
  parentPort!.postMessage({ fatal: error.errno })
} finally {
  parentPort!.close()
}

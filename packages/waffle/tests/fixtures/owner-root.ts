import { PARK_LANE_BYTES } from "../../core/control/park-lane.js"
import { controlLoad } from "../../proc/control.js"
import { directoryState } from "../../proc/directory.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../../proc/owner/lane.js"
import { OwnerControlType } from "../../proc/owner/message-types.js"
import {
  ProcessOwnerService,
  type OwnerPage,
  type OwnerPageMessage,
} from "../../proc/owner/service.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { CallerContext } from "../../vfs/types.js"

const DEFAULT_CAPACITY = 8

/**
 * An owner service with its doorbell and a session leader's root, recording every page message it
 * posts. `cleanup` receives the service's stop.
 */
export function mountOwnerRoot(
  root: {
    readonly key: number
    readonly contextKey: number
    /** The page acknowledges each fatal signal notice before the owner answers its requester. */
    readonly acknowledgeSignals?: boolean
    /** Process rows in the directory; 8 unless given. */
    readonly capacity?: number
  },
  cleanup: (() => void)[],
  page: Omit<OwnerPage, "postMessage"> = {},
) {
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const leader = createWorkerProcessTransport({ capacity: root.capacity ?? DEFAULT_CAPACITY })
  const pipes = new PipePublicationRegistry()
  pipes.registerProcess(leader.pid)
  const pages: OwnerPageMessage[] = []
  const vfsAllocator = new SharedArrayBuffer(8)
  const service = new ProcessOwnerService({
    ...page,
    postMessage: (message) => pages.push(message),
  })
  cleanup.push(() => service.stop())
  service.handle({ type: OwnerControlType.DOORBELL, doorbell })
  service.handle({
    type: OwnerControlType.ROOT,
    key: root.key,
    directory: leader.directory,
    slot: leader.slot,
    pid: leader.pid,
    contextKey: root.contextKey,
    identity: leader.identity,
    pipeRegistry: pipes.handle(),
    vfsAllocator,
    ...(root.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
  })
  /** Register `process`'s launched main image as `key` and return the image's request lane. */
  const register = (key: number, process: WorkerProcessTransport, caller: CallerContext) => {
    const area = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.IMAGE,
      key,
      root: root.key,
      directory: process.directory,
      slot: process.slot,
      pid: process.pid,
      generation: controlLoad(directoryState(process).imageAdmission, 0),
      contextKey: caller.contextKey,
      caller,
      lane: area.lane,
      body: area.body,
      parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
    })
    return new OwnerRequestLane(area, doorbell)
  }
  return { doorbell, leader, pages, service, vfsAllocator, pipes, register }
}

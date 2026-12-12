import { OWNER_DOORBELL_BYTES } from "../../proc/owner/lane.js"
import { OwnerControlType } from "../../proc/owner/message-types.js"
import {
  ProcessOwnerService,
  type OwnerPage,
  type OwnerPageMessage,
} from "../../proc/owner/service.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import { createWorkerProcessTransport } from "../../proc/worker-client.js"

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
  return { doorbell, leader, pages, service, vfsAllocator, pipes }
}

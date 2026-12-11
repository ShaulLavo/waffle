import type { SharedFilesystem } from "../../browser/shared-fs.js"
import type { DescriptorTable } from "../../core/descriptors.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../../proc/owner/lane.js"
import { encodeOwnerRequest } from "../../proc/owner/request-codec.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../../proc/owner/service.js"
import type { OwnerSpawnLaunchPayload, OwnerSpawnRequest } from "../../proc/owner/spawn.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerDescriptorCodec,
} from "../../proc/worker-client.js"
import type { VfsIdentity } from "../../vfs/runtime-bridge.js"

// A process owner on the test's thread, with one root whose image runs as `parentIdentity`: a spawn
// request published on the image's owner lane stages its child through the page's kernel, and the
// launch it posts is kept for the test.

/**
 * The owner, its root's transport and a client for it on `descriptors`, and `publishAndAwait`,
 * which publishes a spawn request on the image's lane and settles with the owner's reply. Child
 * contexts come from `contextKeyStart` on.
 */
export function createTestOwnerHarness(
  sharedFs: SharedFilesystem,
  parentIdentity: VfsIdentity,
  descriptors: DescriptorTable,
  codec: WorkerDescriptorCodec,
  contextKeyStart: number,
) {
  const launches: OwnerSpawnLaunchPayload[] = []
  const owner = new ProcessOwnerService({
    postMessage(msg: OwnerPageMessage) {
      if (msg.type === "launch" && msg.payload.kind === "spawn") launches.push(msg.payload)
    },
  })
  const ownerLane = sharedFs.openSpawnLane(() => {})
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const ownerIds = new ProcessIdentityAllocator()
  const ownerRoot = createWorkerProcessTransport({ identity: ownerIds.buffer, capacity: 8 })
  const pipeRegistry = new PipePublicationRegistry({ processCapacity: 8 })
  pipeRegistry.registerProcess(ownerRoot.pid)
  const vfsAllocator = new SharedArrayBuffer(8)
  Atomics.store(new Int32Array(vfsAllocator), 1, contextKeyStart)
  const area = allocateOwnerRequestArea()
  const imageLane = new OwnerRequestLane(area, doorbell)
  const ownerClient = new WorkerProcessClient({
    transport: ownerRoot,
    descriptors,
    codec,
    postMessage() {},
  })
  owner.handle({ type: "doorbell", doorbell })
  owner.handle({ type: "kernel", lane: ownerLane.sab, epoch: ownerLane.ownerEpoch })
  owner.handle({
    type: "root",
    key: 1,
    directory: ownerRoot.directory,
    slot: ownerRoot.slot,
    pid: ownerRoot.pid,
    contextKey: 0,
    identity: ownerIds.buffer,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator,
  })
  owner.handle({
    type: "image",
    key: 10,
    root: 1,
    directory: ownerRoot.directory,
    slot: workerProcessState(ownerRoot).slot,
    pid: ownerRoot.pid,
    generation: ownerRoot.generation,
    contextKey: parentIdentity.contextKey,
    caller: parentIdentity.caller,
    lane: area.lane,
    body: area.body,
  })
  return {
    launches,
    ownerRoot,
    ownerClient,
    publishAndAwait: (req: OwnerSpawnRequest) => awaitOwnerReply(imageLane, req),
    async close(): Promise<void> {
      owner.handle({ type: "retire-image", key: 10 })
      owner.handle({ type: "release-root", key: 1 })
      owner.handle({ type: "kernel-stopped" })
      await sharedFs.fenceSpawnLane(ownerLane.laneId)
      sharedFs.releaseSpawnLane(ownerLane.laneId)
    },
  }
}

async function awaitOwnerReply(lane: OwnerRequestLane, req: OwnerSpawnRequest): Promise<number> {
  const id = lane.publish(encodeOwnerRequest(req), () => {})
  const deadline = Date.now() + 5_000
  let reply: number | undefined
  while ((reply = lane.result(id)) === undefined) {
    if (Date.now() > deadline) throw new Error("owner spawn reply timed out")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  return reply
}

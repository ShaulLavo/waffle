import type { FifoPipes } from "../../vfs/kernel/fifo.js"
import { RIGHTS_ALL } from "../../core/rights.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../../proc/owner/lane.js"
import { encodeOwnerRequest } from "../../proc/owner/request-codec.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../../proc/owner/service.js"
import type {
  OwnerSpawnLaunchPayload,
  OwnerSpawnRequest,
  OwnerSpawnStep,
} from "../../proc/owner/spawn.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import { pipeSharedHandle } from "../../proc/pipe/shared-pipe.js"
import type { PipeController } from "../../proc/pipes.js"
import { allocateTtyTable, TtyTableView } from "../../proc/tty/table.js"
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js"
import { VfsEngine } from "../../vfs/engine.js"
import { FsContextTable, PinWordRegistry, slotTableByteLength } from "../../vfs/kernel/index.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../../vfs/transport/lane-layout.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../../vfs/transport/index.js"
import type { CallerContext } from "../../vfs/types.js"
import { SpawnHost } from "../../vfs/worker/spawn-host.js"

export function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch)
  return sab
}

export async function createExactOwnerHarness(options?: {
  readonly fifoPipes?: FifoPipes
  readonly onMessage?: (message: OwnerPageMessage) => void
  readonly machineId?: string
  readonly caller?: CallerContext
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void
}) {
  const pinRegistry = new PinWordRegistry()
  const engine = new VfsEngine()
  const processTable = new FsContextTable(engine, {
    pinRegistry,
    fifoPipes: () => options?.fifoPipes,
  })
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    useWaitAsyncDoorbell: true,
    pinRegistry,
    processTable,
  })
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) })
  const spawns = new SpawnHost({ dispatcher, processTable, supervisor })
  const ports: MessagePort[] = []

  const parentCaller: CallerContext = options?.caller ?? {
    contextKey: 100,
    uid: 0,
    gid: 0,
    umask: 0o022,
  }
  const parentSab = makeLaneSab(supervisor.ownerEpoch)
  const parentSlots = new SharedArrayBuffer(slotTableByteLength(64))
  const parentAdmitted = supervisor.registerExternalLane(10, parentSab)
  const parentCh = new MessageChannel()
  ports.push(parentCh.port1, parentCh.port2)
  dispatcher.attachLane(parentAdmitted.view, parentCh.port1, {
    caller: parentCaller,
    slotTable: parentSlots,
  })
  const parentVfs = new VfsGuestClient({
    laneId: 10,
    sab: parentSab,
    doorbellPort: parentCh.port2,
    ownerEpoch: supervisor.ownerEpoch,
    caller: parentCaller,
    slotTable: parentSlots,
  })

  const authSab = makeLaneSab(supervisor.ownerEpoch)
  await spawns.handle({ id: 0, type: "attachAuthorityLane", laneId: 1, sab: authSab }, 0)

  const identities = new ProcessIdentityAllocator()
  const rootTransport = createWorkerProcessTransport({
    pid: 10,
    job: 20,
    identity: identities.buffer,
    cwd: "/",
  })
  const pipeRegistry = new PipePublicationRegistry({ processCapacity: 64 })
  pipeRegistry.registerProcess(rootTransport.pid)
  const vfsAllocator = new SharedArrayBuffer(16)
  Atomics.store(new Int32Array(vfsAllocator), 1, 200)
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const ttyTable = allocateTtyTable()
  const ttyTableView = new TtyTableView(ttyTable)
  const payloads: OwnerSpawnLaunchPayload[] = []
  const errors: unknown[] = []
  const owner = new ProcessOwnerService(
    {
      postMessage: (message: OwnerPageMessage) => {
        options?.onMessage?.(message)
        if (message.type === "launch" && message.payload.kind === "spawn")
          payloads.push(message.payload)
        if (message.type === "fault") errors.push(message.message)
      },
    },
    options?.barrier,
  )
  owner.handle({ type: "doorbell", doorbell })
  owner.handle({ type: "kernel", lane: authSab, epoch: supervisor.ownerEpoch })
  owner.handle({
    type: "root",
    key: 1,
    directory: rootTransport.directory,
    slot: rootTransport.slot,
    pid: rootTransport.pid,
    contextKey: 0,
    identity: identities.buffer,
    pipeRegistry: pipeRegistry.handle(),
    ttyTable,
    vfsAllocator,
    ...(options?.machineId === undefined ? {} : { machineId: options.machineId }),
  })
  const area = allocateOwnerRequestArea()
  owner.handle({
    type: "image",
    key: 1,
    root: 1,
    directory: rootTransport.directory,
    slot: workerProcessState(rootTransport).slot,
    pid: rootTransport.pid,
    generation: rootTransport.generation,
    contextKey: 100,
    caller: parentCaller,
    lane: area.lane,
    body: area.body,
  })
  const requestLane = new OwnerRequestLane(area, doorbell)

  const registerPipe = (
    _pipe: PipeController,
    sampleHandle: ReturnType<PipeController["retain"]>,
  ) => {
    owner.handle({ type: "pipe-register", root: 1, pipe: pipeSharedHandle(sampleHandle.handle()) })
  }

  const submitRaw = async (
    frame: Uint8Array,
  ): Promise<{ readonly result: number; readonly reply: Uint8Array }> => {
    const id = requestLane.publish(frame, () => {})
    const deadline = performance.now() + 5_000
    let result: number | undefined
    while ((result = requestLane.result(id)) === undefined) {
      if (performance.now() > deadline) throw new Error("timed out waiting for owner result")
      await new Promise((r) => setTimeout(r, 1))
    }
    return { result, reply: requestLane.reply(id) }
  }

  const submitSpawn = async (request: OwnerSpawnRequest): Promise<number> => {
    const { result } = await submitRaw(encodeOwnerRequest(request))
    return result
  }

  const dispose = async () => {
    owner.stop()
    parentVfs.close()
    await dispatcher.close()
    for (const port of ports) port.close()
  }

  return {
    engine,
    parentVfs,
    processTable,
    dispatcher,
    supervisor,
    spawns,
    ports,
    rootTransport,
    processOwner: {
      lane: area.lane,
      body: area.body,
      doorbell,
      fault: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      // These tests stop at the launch message, before page-side attachment adoption.
      attachments: { postMessage() {} },
    },
    pipeRegistry,
    ttyTable,
    ttyTableView,
    owner,
    payloads,
    errors,
    registerPipe,
    requestLane,
    submitRaw,
    submitSpawn,
    dispose,
  }
}

export function exactRootSpawnRequest(
  rootKfd: number,
  overrides: Partial<OwnerSpawnRequest> = {},
): OwnerSpawnRequest {
  return {
    executable: "/bin/child",
    argv: ["child"],
    env: {},
    cwd: "/",
    job: 20,
    fds: [],
    exactDescriptors: true,
    bindings: [
      {
        fd: 3,
        reference: 0,
        rightsBase: RIGHTS_ALL,
        rightsInheriting: RIGHTS_ALL,
        preopen: "/",
      },
    ],
    resources: [{ kind: "vfs", resource: "directory", kernelFd: rootKfd }],
    launchData: false,
    ...overrides,
  }
}

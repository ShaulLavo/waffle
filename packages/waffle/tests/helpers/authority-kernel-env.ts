import type { FifoPipes } from "../../vfs/kernel/fifo.js"
import { LaneKernel, type KernelLaneStep } from "../../proc/owner/kernel-lane.js"
import { VfsEngine } from "../../vfs/engine.js"
import type { EndpointHoldHooks } from "../../vfs/kernel/endpoint-holds.js"
import type { VfsLockManager } from "../../vfs/locks.js"
import { FsContextTable, PinWordRegistry, slotTableByteLength } from "../../vfs/kernel/index.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../../vfs/transport/lane-layout.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../../vfs/transport/index.js"
import type { CallerContext } from "../../vfs/types.js"
import { SpawnHost } from "../../vfs/worker/spawn-host.js"

/** A guest lane's shared control block, stamped with the owner epoch the kernel serves. */
export function makeLaneSab(ownerEpoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, ownerEpoch)
  return sab
}

/**
 * A kernel served in this realm with guest lanes and owner authority lanes attached directly:
 * the filesystem side of owner spawn, fork and exec without the page or the owner Worker.
 */
export async function createKernelEnv(
  options: {
    readonly fifoPipes?: FifoPipes
    readonly locks?: VfsLockManager
    readonly endpointHolds?: EndpointHoldHooks
  } = {},
) {
  const engine = new VfsEngine(options)
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) })
  const pinRegistry = new PinWordRegistry()
  const processTable = new FsContextTable(engine, {
    pinRegistry,
    endpointHolds: options.endpointHolds,
    fifoPipes: () => options.fifoPipes,
  })
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    pinRegistry,
    useWaitAsyncDoorbell: true,
  })
  const spawns = new SpawnHost({ supervisor, dispatcher, processTable })
  const clients: VfsGuestClient[] = []
  const ports: MessagePort[] = []
  const laneKernels: LaneKernel[] = []
  let nextLaneId = 10

  const attachGuest = (
    caller: CallerContext,
    slotTable?: SharedArrayBuffer,
  ): {
    readonly laneId: number
    readonly sab: SharedArrayBuffer
    readonly client: VfsGuestClient
    readonly slotTable: SharedArrayBuffer
    readonly slotCells: Int32Array
  } => {
    const laneId = nextLaneId++
    const sab = makeLaneSab(supervisor.ownerEpoch)
    const st = slotTable ?? new SharedArrayBuffer(slotTableByteLength(64))
    const admitted = supervisor.registerExternalLane(laneId, sab)
    // Guests stand in for owner-spawned processes: a fresh context runs as task `caller.contextKey`.
    if (!processTable.getProcess(caller.contextKey)) {
      processTable.createProcess({
        context: caller.contextKey,
        caller,
        task: { taskPid: caller.contextKey },
      })
    }
    const ch = new MessageChannel()
    ports.push(ch.port1, ch.port2)
    dispatcher.attachLane(admitted.view, ch.port1, { caller, slotTable: st })
    const client = new VfsGuestClient({
      laneId,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
      slotTable: st,
    })
    clients.push(client)
    return { laneId, sab, client, slotTable: st, slotCells: new Int32Array(st) }
  }

  const attachAuthority = async (
    barrier?: (step: KernelLaneStep) => Promise<void> | void,
  ): Promise<{
    readonly laneId: number
    readonly kernel: LaneKernel
    readonly sab: SharedArrayBuffer
  }> => {
    const laneId = nextLaneId++
    const sab = makeLaneSab(supervisor.ownerEpoch)
    const channel = barrier ? new MessageChannel() : undefined
    if (channel) ports.push(channel.port1, channel.port2)
    await spawns.handle(
      { id: 0, type: "attachAuthorityLane", laneId, sab, doorbellPort: channel?.port1 },
      0,
    )
    const kernel = new LaneKernel(
      sab,
      supervisor.ownerEpoch,
      barrier,
      channel ? null : undefined,
      channel?.port2,
    )
    laneKernels.push(kernel)
    return { laneId, kernel, sab }
  }

  const dispose = async () => {
    for (const k of laneKernels) await k.stopped()
    for (const c of clients) c.close()
    for (const p of ports) p.close()
    try {
      await dispatcher.close()
    } finally {
      supervisor.terminateOwner("test cleanup")
    }
  }

  return {
    engine,
    processTable,
    supervisor,
    dispatcher,
    spawns,
    attachGuest,
    attachAuthority,
    dispose,
  }
}

export type KernelEnv = Awaited<ReturnType<typeof createKernelEnv>>

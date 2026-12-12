import type { ExecSelection } from "../../vfs/kernel/exec-successor.js"
import type { ReservedSuccessor } from "../../browser/process-broker/contracts.js"
import type { FsContextTable } from "../../vfs/kernel/process-table.js"
import type { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../../vfs/transport/supervisor.js"
import type { CallerContext } from "../../vfs/types.js"
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  revokeVfsIdentity,
  wakeVfsLaneLost,
  type VfsConnection,
  type VfsIdentity,
} from "../../vfs/runtime-bridge.js"

export function createTestIdentity(parent?: VfsIdentity): VfsIdentity {
  if (parent) return createProcessVfsIdentity(parent)
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
    ownerStates: createOwnerStatesBuffer(),
  })
}

export function connectTestIdentity(identity: VfsIdentity): {
  readonly client: VfsConnection
  readonly server: VfsConnection
} {
  const channel = new MessageChannel()
  return {
    client: { ...identity, port: channel.port2 },
    server: { ...identity, port: channel.port1 },
  }
}

export function createTestConnection(parent?: VfsIdentity): {
  readonly client: VfsConnection
  readonly server: VfsConnection
} {
  return connectTestIdentity(createTestIdentity(parent))
}

interface LocalKernel {
  readonly supervisor: LaneSupervisor
  readonly dispatcher: VfsKernelDispatcher
  readonly processTable: FsContextTable
}

/**
 * The page filesystem's lane attach and exec staging against an in-thread kernel, mirroring
 * `SharedFilesystem`: a staged successor's lane is attached before its Worker connects, and its
 * `connect` takes that attached doorbell instead of attaching again.
 */
export function localProcessFilesystem(kernel: LocalKernel, ports: MessagePort[]) {
  const staged = new Map<number, MessagePort>()
  const parks = new Map<number, { readonly sab: SharedArrayBuffer; release(): void }>()
  const attach = (
    identity: VfsIdentity,
    caller: CallerContext,
    park?: { readonly sab: SharedArrayBuffer; release(): void },
  ) => {
    const channel = new MessageChannel()
    ports.push(channel.port1, channel.port2)
    const admitted = kernel.supervisor.registerExternalLane(identity.laneId, identity.sab)
    if (park) parks.set(identity.laneId, park)
    kernel.dispatcher.attachLane(admitted.view, channel.port1, {
      caller,
      slotTable: identity.slotTable,
      ...(park ? { park: park.sab } : {}),
    })
    return channel.port2
  }
  const releasePark = (laneId: number) => {
    const hold = parks.get(laneId)
    if (!hold) return
    parks.delete(laneId)
    hold.release()
  }
  return {
    serveKernelEndpoints: () => Promise.resolve(),
    connect(
      identity: VfsIdentity,
      park?: { readonly sab: SharedArrayBuffer; release(): void },
    ): VfsConnection {
      const port = staged.get(identity.laneId)
      staged.delete(identity.laneId)
      if (port) {
        park?.release()
        return { ...identity, port }
      }
      const stagedPark = parks.get(identity.laneId)
      return { ...identity, port: attach(identity, identity.caller, park ?? stagedPark) }
    },
    revokeLane(identity: VfsIdentity) {
      wakeVfsLaneLost(identity)
      return kernel.dispatcher.detachLaneSettled(identity.laneId, { releasePin: false })
    },
    async retirePredecessor(identity: VfsIdentity, successor: number) {
      revokeVfsIdentity(identity)
      await kernel.dispatcher.detachLaneSettled(identity.laneId)
      await kernel.processTable.retireContext(identity.contextKey, successor)
      releasePark(identity.laneId)
    },
    async reserveSuccessor(
      source: VfsIdentity,
      selection: ExecSelection,
      cwd?: string,
      park?: { readonly sab: SharedArrayBuffer; release(): void },
    ): Promise<ReservedSuccessor> {
      const identity = createProcessVfsIdentity(source)
      const table = kernel.processTable
      const kernelFds = await table.reserveExec(
        source.contextKey,
        identity.contextKey,
        selection,
        0,
      )
      const proc = table.claimSpawned(
        identity.contextKey,
        "adopt",
        source.contextKey,
        source.caller,
      )
      if (cwd === "/") await table.resetCwdToRoot(identity.contextKey)
      else if (cwd !== undefined) await table.chdir(identity.contextKey, cwd)
      staged.set(identity.laneId, attach(identity, proc.caller, park))
      proc.pendingPort = undefined
      return {
        identity,
        kernelFds,
        populate: () => table.populateExec(identity.contextKey),
        publish: () => table.publishProcess(identity.contextKey),
        rollback: async () => {
          revokeVfsIdentity(identity)
          staged.delete(identity.laneId)
          releasePark(identity.laneId)
          kernel.supervisor.releaseLane(identity.laneId)
          await table.exitProcess(identity.contextKey)
        },
      }
    },
    stagePark(laneId: number, park?: { readonly sab: SharedArrayBuffer; release(): void }) {
      if (park) parks.set(laneId, park)
    },
    releasePark,
    revoke: revokeVfsIdentity,
    reap(identity: VfsIdentity) {
      revokeVfsIdentity(identity)
      releasePark(identity.laneId)
    },
    async quiesce(identity: VfsIdentity) {
      releasePark(identity.laneId)
    },
  }
}

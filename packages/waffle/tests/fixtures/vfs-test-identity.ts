import type { StagedSuccessor } from "../../browser/process-broker/contracts.js";
import type { KernelProcessTable } from "../../vfs/kernel/process-table.js";
import type { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../../vfs/transport/supervisor.js";
import type { CallerContext } from "../../vfs/types.js";
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  revokeVfsIdentity,
  type VfsConnection,
  type VfsIdentity,
} from "../../vfs/runtime-bridge.js";

export function createTestIdentity(parent?: VfsIdentity): VfsIdentity {
  if (parent) return createProcessVfsIdentity(parent);
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
    ownerStates: createOwnerStatesBuffer(),
  });
}

export function connectTestIdentity(identity: VfsIdentity): {
  readonly client: VfsConnection;
  readonly server: VfsConnection;
} {
  const channel = new MessageChannel();
  return {
    client: { ...identity, port: channel.port2 },
    server: { ...identity, port: channel.port1 },
  };
}

export function createTestConnection(parent?: VfsIdentity): {
  readonly client: VfsConnection;
  readonly server: VfsConnection;
} {
  return connectTestIdentity(createTestIdentity(parent));
}

interface LocalKernel {
  readonly supervisor: LaneSupervisor;
  readonly dispatcher: VfsKernelDispatcher;
  readonly processTable: KernelProcessTable;
}

/**
 * The page filesystem's lane attach and exec staging against an in-thread kernel, mirroring
 * `SharedFilesystem`: a staged successor's lane is attached before its Worker connects, and its
 * `connect` takes that attached doorbell instead of attaching again.
 */
export function localProcessFilesystem(kernel: LocalKernel, ports: MessagePort[]) {
  const staged = new Map<number, MessagePort>();
  const attach = (identity: VfsIdentity, caller: CallerContext) => {
    const channel = new MessageChannel();
    ports.push(channel.port1, channel.port2);
    const admitted = kernel.supervisor.registerExternalLane(identity.laneId, identity.sab);
    kernel.dispatcher.attachLane(admitted.view, channel.port1, {
      caller,
      slotTable: identity.slotTable,
    });
    return channel.port2;
  };
  return {
    connect(identity: VfsIdentity): VfsConnection {
      const port = staged.get(identity.laneId);
      staged.delete(identity.laneId);
      return { ...identity, port: port ?? attach(identity, identity.caller) };
    },
    async stageSuccessor(
      source: VfsIdentity,
      keptFds: readonly number[],
    ): Promise<StagedSuccessor> {
      const identity = createProcessVfsIdentity(source);
      const table = kernel.processTable;
      const kernelFds = keptFds.length
        ? table.spawnProcess(source.pid, identity.pid, keptFds, 0)
        : [];
      const mode = keptFds.length ? "adopt" : "create";
      const proc = table.claimSpawned(identity.pid, mode, source.pid, source.caller);
      staged.set(identity.laneId, attach(identity, proc.caller));
      proc.pendingPort = undefined;
      return {
        identity,
        kernelFds,
        publish: () => table.publishProcess(identity.pid),
        rollback: async () => {
          revokeVfsIdentity(identity);
          staged.delete(identity.laneId);
          kernel.supervisor.releaseLane(identity.laneId);
          await table.exitProcess(identity.pid);
        },
      };
    },
    revoke: revokeVfsIdentity,
    reap: revokeVfsIdentity,
    async quiesce() {},
  };
}

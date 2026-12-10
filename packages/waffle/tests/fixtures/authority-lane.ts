import type { SpawnLane } from "../../browser/process-broker/contracts.js";
import { VfsEngine } from "../../vfs/engine.js";
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../../vfs/transport/lane-layout.js";
import { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../../vfs/transport/supervisor.js";
import type { SpawnHost } from "../../vfs/worker/spawn-host.js";

/** What a fake kernel answers on the owner's authority lane. */
export interface FakeKernel {
  spawnFds(parentContext: number, childContext: number, fds: readonly number[]): Promise<number[]>;
  exitProcess(context: number): Promise<void>;
}

function laneBuffer(epoch: number): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, epoch);
  return sab;
}

/**
 * An authority lane served by the production dispatcher, with `kernel` answering its two
 * requests. `close` detaches the lane, as a kernel Worker's exit would.
 */
export function fakeKernelLane(kernel: FakeKernel): SpawnLane & { close(): void } {
  const supervisor = new LaneSupervisor();
  const dispatcher = new VfsKernelDispatcher(new VfsEngine(), supervisor);
  const laneId = 1;
  const sab = laneBuffer(supervisor.ownerEpoch);
  const admitted = supervisor.registerExternalLane(laneId, sab);
  const channel = new MessageChannel();
  dispatcher.attachAuthorityLane(
    admitted.view,
    (request) => {
      if (request.type === "spawnFds") {
        return kernel.spawnFds(request.sourceContext, request.childContext, request.fds);
      }
      if (request.type === "exitProcess") {
        return kernel.exitProcess(request.context);
      }
      return Promise.reject(new Error(`Unsupported fake authority request: ${request.type}`));
    },
    channel.port1,
  );
  return {
    laneId,
    sab,
    ownerEpoch: supervisor.ownerEpoch,
    port: channel.port2,
    close: () => {
      channel.port2.close();
      void dispatcher.close();
    },
  };
}

/**
 * `openSpawnLane`, `fenceSpawnLane` and `releaseSpawnLane` over an in-thread kernel's `SpawnHost`, as
 * `SharedFilesystem` does over the kernel Worker. `stop()` stands in for the kernel Worker's
 * stop and runs every registered listener once.
 */
export function localSpawnLanes(spawns: SpawnHost, supervisor: LaneSupervisor) {
  const listeners = new Set<() => void>();
  let nextLane = 1000;
  return {
    openSpawnLane(stopped: () => void): SpawnLane {
      const laneId = nextLane++;
      const sab = laneBuffer(supervisor.ownerEpoch);
      const channel = new MessageChannel();
      listeners.add(() => {
        channel.port2.close();
        stopped();
      });
      void spawns.handle(
        { id: 0, type: "attachAuthorityLane", laneId, sab, doorbellPort: channel.port1 },
        0,
      );
      return { laneId, sab, ownerEpoch: supervisor.ownerEpoch, port: channel.port2 };
    },
    async fenceSpawnLane(laneId: number): Promise<boolean> {
      await spawns.handle({ id: 0, type: "fenceSpawnLane", laneId }, 0);
      return true;
    },
    /** No page-side charge to return here. */
    releaseSpawnLane(): void {},
    stop(): void {
      const taken = Array.from(listeners);
      listeners.clear();
      for (const listener of taken) listener();
    },
  };
}

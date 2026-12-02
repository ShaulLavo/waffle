import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { VfsEngine } from "../vfs/engine.js";
import { KernelProcessTable } from "../vfs/kernel/process-table.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";

interface InstanceEntry {
  readonly dispatcher: VfsKernelDispatcher;
  readonly supervisor: LaneSupervisor;
  readonly ready: Promise<void>;
}

const instances = new Map<number, InstanceEntry>();

type WorkerMsg =
  | {
      readonly type: "create-instance";
      readonly instanceId: number;
      readonly backend?: "tmpfs" | "diskfs";
      readonly laneId: number;
      readonly pid: number;
      readonly sab: SharedArrayBuffer;
      readonly port: MessagePort;
    }
  | {
      readonly type: "attach-lane";
      readonly instanceId: number;
      readonly laneId: number;
      readonly pid: number;
      readonly sab: SharedArrayBuffer;
      readonly port: MessagePort;
    }
  | {
      readonly type: "dispose-instance";
      readonly instanceId: number;
    };

function startInstance(msg: Extract<WorkerMsg, { type: "create-instance" }>): void {
  const budget = new TmpfsBudget(128 * 1024 * 1024);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const supervisor = new LaneSupervisor();
  const processTable = new KernelProcessTable(engine);
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    useWaitAsyncDoorbell: true,
  });
  const ready = (async () => {
    if (msg.backend === "diskfs") {
      const disk = new FaultingMemoryDisk();
      const driver = await DiskfsDriver.open(disk, {
        volumeId: `test-diskfs-${msg.instanceId}`,
        formatIfEmpty: true,
        rootMode: 0o755,
        uid: 1000,
        gid: 1000,
      });
      await engine.mount({ at: "/", driver, type: "diskfs" });
    } else {
      await engine.mount({
        at: "/",
        driver: new TmpfsDriver({
          volumeId: `test-tmpfs-${msg.instanceId}`,
          budget,
          rootMode: 0o755,
          uid: 1000,
          gid: 1000,
        }),
        type: "tmpfs",
      });
    }
    await engine.mount({
      at: "/tmp",
      driver: new TmpfsDriver({
        volumeId: `test-tmp-${msg.instanceId}`,
        budget,
        rootMode: 0o1777,
        uid: 1000,
        gid: 1000,
      }),
      type: "tmpfs",
      createMountPoint: true,
    });
    const admitted = supervisor.registerExternalLane(msg.laneId, msg.sab);
    dispatcher.attachLane(admitted.view, msg.port, {
      caller: { uid: 1000, gid: 1000, groups: [], pid: msg.pid, umask: 0 },
    });
  })();
  instances.set(msg.instanceId, { dispatcher, supervisor, ready });
}

async function attachLane(msg: Extract<WorkerMsg, { type: "attach-lane" }>): Promise<void> {
  const existing = instances.get(msg.instanceId);
  if (!existing) return;
  await existing.ready;
  const admitted = existing.supervisor.registerExternalLane(msg.laneId, msg.sab);
  existing.dispatcher.attachLane(admitted.view, msg.port, {
    caller: { uid: 1000, gid: 1000, groups: [], pid: msg.pid, umask: 0 },
  });
}

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<WorkerMsg>) => void) | null;
};

scope.onmessage = (event: MessageEvent<WorkerMsg>) => {
  const msg = event.data;
  if (msg.type === "create-instance") {
    startInstance(msg);
    return;
  }
  if (msg.type === "attach-lane") {
    void attachLane(msg);
    return;
  }
  const existing = instances.get(msg.instanceId);
  if (!existing) return;
  instances.delete(msg.instanceId);
  void existing.ready.then(() => existing.dispatcher.close()).catch(() => {});
};

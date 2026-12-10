import { VfsEngine } from "../../vfs/engine.js";
import { KernelProcessTable } from "../../vfs/kernel/index.js";
import { TmpfsBudget, TmpfsDriver } from "../../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../../vfs/transport/index.js";
import type { CallerContext } from "../../vfs/types.js";

/** An in-process kernel whose lanes for one pid stand for one process's threads. */
export async function inProcessKernel(caller: CallerContext, cleanups: (() => unknown)[]) {
  const budget = new TmpfsBudget(16 * 1024 * 1024);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  await engine.mount({
    at: "/",
    type: "tmpfs",
    driver: new TmpfsDriver({ budget, rootMode: 0o777, uid: 0, gid: 0 }),
  });
  const processTable = new KernelProcessTable(engine);
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const lanes: VfsGuestClient[] = [];
  cleanups.push(async () => {
    await dispatcher.close();
    for (const lane of lanes) lane.close();
    supervisor.terminateOwner("test cleanup");
  });
  const lane = (context: number): VfsGuestClient => {
    const laneCaller: CallerContext = { ...caller, contextKey: context };
    const admitted = supervisor.admitLane();
    const channel = new MessageChannel();
    dispatcher.attachLane(admitted.view, channel.port1, { caller: laneCaller });
    const client = new VfsGuestClient({
      laneId: admitted.view.laneId,
      sab: admitted.view.sab,
      doorbellPort: channel.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller: laneCaller,
    });
    lanes.push(client);
    return client;
  };
  return { lane };
}

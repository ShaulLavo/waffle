import { afterEach, expect, test } from "bun:test";
import { VfsEngine } from "../vfs/engine.js";
import { KernelProcessTable } from "../vfs/kernel/index.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import type { CallerContext } from "../vfs/types.js";

// The filesystem kernel keeps one live umask per process, in its caller context.
const caller: CallerContext = { pid: 10, uid: 1000, gid: 1000, groups: [], umask: 0o022 };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function table() {
  const processes = new KernelProcessTable(new VfsEngine());
  processes.createProcess({ pid: 10, caller });
  return processes;
}

const maskOf = (processes: KernelProcessTable, pid: number) =>
  processes.getProcess(pid)!.caller.umask;

test("umask exchanges the process's live mask and returns the previous one", () => {
  const processes = table();
  expect(processes.exchangeUmask(10, 0o027)).toBe(0o022);
  expect(processes.exchangeUmask(10, 0o1077)).toBe(0o027);
  expect(maskOf(processes, 10)).toBe(0o077);
});

test("a child staged with cloned descriptors starts with its parent's live mask", () => {
  const processes = table();
  processes.exchangeUmask(10, 0o027);
  processes.spawnProcess(10, 11, [], 1);
  expect(maskOf(processes, 11)).toBe(0o027);
  // The child's own change reaches its children, not its parent.
  processes.publishProcess(11);
  processes.exchangeUmask(11, 0o077);
  processes.spawnProcess(11, 12, [], 1);
  expect(maskOf(processes, 12)).toBe(0o077);
  expect(maskOf(processes, 10)).toBe(0o027);
});

test("a created spawn or exec record takes its parent's live mask, not the requester's copy", async () => {
  const processes = table();
  processes.exchangeUmask(10, 0o007);
  // The requester's caller still names the mask the parent started with.
  const staged = processes.claimSpawned(13, "create", 10, caller);
  expect(staged.caller.umask).toBe(0o007);
  // A failed exec exits the staged record; its source keeps its mask.
  await processes.exitProcess(13);
  expect(maskOf(processes, 10)).toBe(0o007);
});

test("replacing credentials keeps the live mask", () => {
  const processes = table();
  processes.exchangeUmask(10, 0o077);
  processes.setCaller(10, { ...caller, uid: 0, gid: 0, umask: 0o022 });
  expect(processes.getProcess(10)!.caller).toMatchObject({ uid: 0, umask: 0o077 });
});

/** An in-process kernel whose lanes for one pid stand for one process's threads. */
async function kernel() {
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
  const lane = (pid: number): VfsGuestClient => {
    const laneCaller: CallerContext = { ...caller, pid };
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

test("every thread of a process shares one mask, which every create applies", async () => {
  const { lane } = await kernel();
  const first = lane(20);
  expect(await first.umask(0o027)).toBe(0o022);
  // A thread attaching after the change does not reset it.
  const second = lane(20);
  const fd = await second.open("/shared", { access: "write", create: true, mode: 0o666 });
  await second.closeFd(fd);
  expect((await first.stat("/shared")).mode & 0o7777).toBe(0o640);
  await second.mkdir("/dir", 0o777);
  expect((await first.stat("/dir")).mode & 0o7777).toBe(0o750);
  expect(await second.umask(0)).toBe(0o027);
  expect(await first.umask(0o022)).toBe(0);
  // Another process keeps its own mask.
  expect(await lane(21).umask(0o022)).toBe(0o022);
});

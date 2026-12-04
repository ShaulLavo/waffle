import { expect, test } from "bun:test";
import { VfsEngine } from "../vfs/engine.js";
import { KernelProcessTable } from "../vfs/kernel/index.js";
import type { CallerContext } from "../vfs/types.js";

const caller: CallerContext = { pid: 10, uid: 0, gid: 0, groups: [], umask: 0o022 };
const SIGTERM = 15;

/** A session led by pid 4, a group led by pid 5 in it, and the spawning parent 10 in both. */
function table() {
  const processes = new KernelProcessTable(new VfsEngine());
  processes.createProcess({ pid: 4 });
  processes.createProcess({ pid: 5, ppid: 4, pgid: 5, sid: 4 });
  processes.createProcess({ pid: 10, ppid: 5, pgid: 5, sid: 4, caller });
  const signalled: number[] = [];
  processes.onSignalDelivered((pid) => signalled.push(pid));
  return { processes, signalled };
}

function membership(processes: KernelProcessTable, pid: number) {
  const proc = processes.getProcess(pid)!;
  return { pgid: proc.pgid, sid: proc.sid };
}

test("R1 #8: a child spawned with cloned fds joins its parent's group and session", () => {
  const { processes, signalled } = table();
  processes.spawnProcess(10, 11, [], 1);
  expect(membership(processes, 11)).toEqual({ pgid: 5, sid: 4 });
  // A signal to the parent's group reaches the child as well.
  processes.deliverSignalToGroup(5, SIGTERM);
  expect(signalled.toSorted((a, b) => a - b)).toEqual([5, 10, 11]);
});

test("R1 #8: a child attached without fds joins its parent's group and session", () => {
  const { processes } = table();
  processes.claimSpawned(12, "create", 10, caller);
  expect(membership(processes, 12)).toEqual({ pgid: 5, sid: 4 });
});

test("R1 #8: a child attached after its parent exited still joins the parent's group", async () => {
  const { processes, signalled } = table();
  await processes.exitProcess(10);
  processes.claimSpawned(13, "create", 10, caller);
  expect(membership(processes, 13)).toEqual({ pgid: 5, sid: 4 });
  processes.deliverSignalToGroup(5, SIGTERM);
  expect(signalled.toSorted((a, b) => a - b)).toEqual([5, 13]);
});

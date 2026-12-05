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
  // R2 #4: staged, the child is not yet a member a group signal selects.
  processes.deliverSignalToGroup(5, SIGTERM);
  expect(signalled.toSorted((a, b) => a - b)).toEqual([5, 10]);
  // Published, a signal to the parent's group reaches the child as well.
  processes.publishProcess(11);
  signalled.length = 0;
  processes.deliverSignalToGroup(5, SIGTERM);
  expect(signalled.toSorted((a, b) => a - b)).toEqual([5, 10, 11]);
});

test("R2 #4: a staged child does not keep its group selectable as a foreground group", async () => {
  const processes = new KernelProcessTable(new VfsEngine());
  processes.createProcess({ pid: 4 });
  const pty = processes.ptyManager.allocatePair(caller);
  processes.setControllingTerminal(4, pty.id);
  processes.createProcess({ pid: 20, ppid: 4, pgid: 20, sid: 4, caller });
  processes.spawnProcess(20, 21, [], 1);
  // The group's last published member exits while the spawn is still staged.
  await processes.exitProcess(20);
  expect(() => processes.setForegroundProcessGroup(4, pty.id, 20)).toThrow(
    "Process group 20 is not in terminal's session",
  );
  processes.publishProcess(21);
  processes.setForegroundProcessGroup(4, pty.id, 20);
  expect(processes.ptyManager.getPair(pty.id)!.foregroundPgid).toBe(20);
});

/**
 * Session 30 owns the PTY, and its only published member spawns child 31, which stays staged
 * after SPAWN_FDS. Session leader 40 holds the PTY's master side open and wants it next.
 */
async function sessionLeaderExitsDuringSpawn() {
  const processes = new KernelProcessTable(new VfsEngine());
  processes.createProcess({ pid: 30, caller });
  processes.createProcess({ pid: 40, caller });
  const pty = processes.ptyManager.allocatePair(caller);
  processes.setControllingTerminal(30, pty.id);
  processes.spawnProcess(30, 31, [], 1);
  await processes.exitProcess(30);
  // R4 #1: the staged child's lane can open /dev/tty before publication; it must not resolve.
  expect(processes.getControllingPtyId(31)).toBeUndefined();
  const pair = processes.ptyManager.getPair(pty.id)!;
  // TIOCGPGRP reads these: the dead session no longer owns the terminal.
  expect({ sessionId: pair.sessionId, foregroundPgid: pair.foregroundPgid }).toEqual({
    sessionId: 0,
    foregroundPgid: 0,
  });
  // TIOCSCTTY from another session leader succeeds while the child is still staged.
  processes.setControllingTerminal(40, pty.id);
  expect(pair.sessionId).toBe(40);
  expect(processes.getControllingPtyId(31)).toBeUndefined();
  return { processes, pair };
}

test("R3 #1: a staged child does not keep a dead session's terminal; refusing it leaves the new owner", async () => {
  const { processes, pair } = await sessionLeaderExitsDuringSpawn();
  await processes.exitProcess(31);
  expect({ sessionId: pair.sessionId, foregroundPgid: pair.foregroundPgid }).toEqual({
    sessionId: 40,
    foregroundPgid: 40,
  });
});

test("R3 #1: a staged child published after its session lost the terminal has none", async () => {
  const { processes, pair } = await sessionLeaderExitsDuringSpawn();
  processes.publishProcess(31);
  expect(processes.getControllingPtyId(31)).toBeUndefined();
  await processes.exitProcess(31);
  expect(pair.sessionId).toBe(40);
});

test("PR924 #1: a session's last exit with no staged member visits no other record", async () => {
  const processes = new KernelProcessTable(new VfsEngine());
  // Many exited records from other sessions, which the exit must not walk.
  for (let pid = 100; pid < 2100; pid++) {
    processes.createProcess({ pid, caller: { ...caller, pid } });
    await processes.exitProcess(pid);
  }
  processes.createProcess({ pid: 30, caller });
  const pty = processes.ptyManager.allocatePair(caller);
  processes.setControllingTerminal(30, pty.id);
  const records = Reflect.get(processes, "processes") as Map<number, unknown>;
  const values = records.values.bind(records);
  let visited = 0;
  Reflect.set(records, "values", function* () {
    for (const record of values()) {
      visited++;
      yield record;
    }
  });
  await processes.exitProcess(30);
  expect(processes.ptyManager.getPair(pty.id)!.sessionId).toBe(0);
  expect(visited).toBe(0);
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
  processes.publishProcess(13);
  processes.deliverSignalToGroup(5, SIGTERM);
  expect(signalled.toSorted((a, b) => a - b)).toEqual([5, 13]);
});

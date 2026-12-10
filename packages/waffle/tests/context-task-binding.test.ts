import { afterEach, expect, test } from "bun:test";
import { Errno } from "../vfs/errno.js";
import { slotTableByteLength } from "../vfs/kernel/index.js";
import { NO_TASK, type TaskBinding } from "../vfs/kernel/task-binding.js";
import { callersEqual } from "../vfs/transport/dispatcher-state.js";
import { VfsGuestClient } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";
import { createKernelEnv, makeLaneSab, type KernelEnv } from "./helpers/authority-kernel-env.js";

// The filesystem kernel names a process by its context key. The owner task id rides on the
// context for process identity and lock ownership only: every route that makes a context binds
// the task it runs for, an exec successor keeps its predecessor's, and an embedder identity
// runs for none. Context numbers and task ids differ throughout so a mix-up cannot pass.

const envs: KernelEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose();
});

const caller = (context: number): CallerContext => ({
  contextKey: context,
  uid: 0,
  gid: 0,
  umask: 0o022,
});
const decoder = new TextDecoder();
const RANGE = { style: "posix", type: "exclusive", length: 8n } as const;

async function kernelEnv(): Promise<KernelEnv> {
  const env = await createKernelEnv();
  envs.push(env);
  return env;
}

/** A guest lane on `context`, created first as a process running for `task`. */
function guest(env: KernelEnv, context: number, task: TaskBinding | undefined) {
  env.processTable.createProcess({ context, caller: caller(context), ...(task ? { task } : {}) });
  return env.attachGuest(caller(context));
}

/** The task binding of `context`'s record. */
function taskOf(env: KernelEnv, context: number): TaskBinding {
  const proc = env.processTable.requireProcess(context);
  return { taskPid: proc.taskPid, parentTaskPid: proc.parentTaskPid };
}

/** `l_pid` of the lock covering `[start, start + 8)` of `fd`, as F_GETLK reports it. */
async function lockPid(client: VfsGuestClient, fd: number, start: bigint) {
  return (await client.fcntlGetLock(fd, { ...RANGE, start }))?.pid;
}

/**
 * Attach `context` to a new lane and publish it, as a spawned image does: `adopt` takes its
 * pending record, `create` makes the record at attach.
 */
async function attachSpawned(
  env: KernelEnv,
  laneId: number,
  context: number,
  source: number,
  mode: "adopt" | "create",
) {
  const sab = makeLaneSab(env.supervisor.ownerEpoch);
  const slotTable = new SharedArrayBuffer(slotTableByteLength(64));
  const channel = new MessageChannel();
  await env.spawns.handle(
    {
      id: 0,
      type: "attachSpawnedLane",
      laneId,
      context,
      sab,
      doorbellPort: channel.port1,
      mode,
      sourceContext: source,
      parentCaller: caller(source),
      slotTable,
    },
    0,
  );
  await env.spawns.handle({ id: 0, type: "publishProcess", context }, 0);
  return new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: channel.port2,
    ownerEpoch: env.supervisor.ownerEpoch,
    caller: caller(context),
    slotTable,
  });
}

test("every route that makes a context binds the owner task it runs for", async () => {
  const env = await kernelEnv();
  const parentTask = { taskPid: 7, parentTaskPid: 1 };
  const parent = guest(env, 40, parentTask);
  const fd = await parent.client.open("/locks", { access: "readwrite", create: true });
  const auth = await env.attachAuthority();

  // Owner spawn without file actions, and with them: STAGE_CONTEXT carries the child's task.
  await auth.kernel.stageContext({
    parentContext: 40,
    childContext: 41,
    task: { taskPid: 9, parentTaskPid: 7 },
  });
  await auth.kernel.stageContext({
    parentContext: 40,
    childContext: 42,
    task: { taskPid: 10, parentTaskPid: 7 },
    actions: [{ kind: "close", fd }],
  });
  // The clone-only route: SPAWN_FDS over the authority lane packs the task beside the fds.
  await auth.kernel.spawnFds(40, 43, [fd], { taskPid: 11, parentTaskPid: 7 });
  expect(taskOf(env, 41)).toEqual({ taskPid: 9, parentTaskPid: 7 });
  expect(taskOf(env, 42)).toEqual({ taskPid: 10, parentTaskPid: 7 });
  expect(taskOf(env, 43)).toEqual({ taskPid: 11, parentTaskPid: 7 });

  // Fork: the child context runs for the new task under the parent's task, and a successor the
  // fork child stages for its exec keeps that task.
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 44, 12);
  expect(taskOf(env, 44)).toEqual({ taskPid: 12, parentTaskPid: 7 });
  await auth.kernel.stageContext({ parentContextKey: childKey, childContext: 45, sameTask: true });
  expect(taskOf(env, 45)).toEqual({ taskPid: 12, parentTaskPid: 7 });
  expect(taskOf(env, 40)).toEqual(parentTask);

  // An embedder identity is a real context with no task.
  guest(env, 46, undefined);
  expect(taskOf(env, 46)).toEqual({ taskPid: NO_TASK, parentTaskPid: NO_TASK });
});

test("every route that makes a context gives its caller that context's key", async () => {
  const env = await kernelEnv();
  const parent = guest(env, 80, { taskPid: 41, parentTaskPid: 1 });
  const fd = await parent.client.open("/caller", { access: "readwrite", create: true });
  const auth = await env.attachAuthority();
  await auth.kernel.stageContext({
    parentContext: 80,
    childContext: 81,
    task: { taskPid: 42, parentTaskPid: 41 },
  });
  await auth.kernel.spawnFds(80, 82, [fd], { taskPid: 43, parentTaskPid: 41 });
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 83, 44);
  await auth.kernel.stageContext({ parentContextKey: childKey, childContext: 84, sameTask: true });
  const created = await attachSpawned(env, 901, 85, 80, "create");
  try {
    // Each child is made from its parent's caller, yet names its own context, so a sibling lane
    // that attaches with the context's caller compares equal to it.
    for (const context of [80, 81, 82, 83, 84, 85]) {
      const recorded = env.processTable.requireProcess(context).caller;
      expect(recorded.contextKey).toBe(context);
      expect(callersEqual(recorded, caller(context))).toBe(true);
    }
  } finally {
    created.close();
  }
});

test("caller equality compares the context key with the credentials, never the umask", () => {
  expect(callersEqual(caller(90), caller(90))).toBe(true);
  expect(callersEqual(caller(90), { ...caller(90), umask: 0o077 })).toBe(true);
  expect(callersEqual(caller(90), caller(91))).toBe(false);
  expect(callersEqual(caller(90), { ...caller(90), uid: 1000 })).toBe(false);
});

test("F_GETLK names the owning task for parent, fork child and embedder locks", async () => {
  const env = await kernelEnv();
  const parent = guest(env, 50, { taskPid: 21, parentTaskPid: 1 });
  const embedder = guest(env, 51, undefined);
  const observer = guest(env, 52, { taskPid: 22, parentTaskPid: 1 });
  const parentFd = await parent.client.open("/locks", { access: "readwrite", create: true });
  const embedderFd = await embedder.client.open("/locks", { access: "readwrite" });
  const observerFd = await observer.client.open("/locks", { access: "readwrite" });
  await parent.client.fcntlLock(parentFd, { ...RANGE, start: 0n });
  await embedder.client.fcntlLock(embedderFd, { ...RANGE, start: 16n });

  const auth = await env.attachAuthority();
  await auth.kernel.forkEnterChild(parent.laneId, 53, 23);
  // The fork child shares the parent's lane; its own lock belongs to its own task.
  await parent.client.fcntlLock(parentFd, { ...RANGE, start: 32n });

  expect(await lockPid(observer.client, observerFd, 0n)).toBe(21);
  expect(await lockPid(observer.client, observerFd, 32n)).toBe(23);
  // An owner with no task reports 0, as a lock held by no process does.
  expect(await lockPid(observer.client, observerFd, 16n)).toBe(0);
});

/** Wait until `count` lock requests are parked in the engine's lock manager. */
async function parkedLockWaiters(env: KernelEnv, count: number): Promise<void> {
  const inodes = Reflect.get(env.engine.locks, "inodes") as ReadonlyMap<
    string,
    { readonly waiters: readonly unknown[] }
  >;
  const parked = () =>
    Array.from(inodes.values()).reduce((n, state) => n + state.waiters.length, 0);
  while (parked() < count) await Bun.sleep(1);
}

test("a flock waiter belongs to its context's task, so another task's exit never cancels it", async () => {
  const env = await kernelEnv();
  const holder = guest(env, 70, { taskPid: 41, parentTaskPid: 1 });
  const waiter = guest(env, 71, { taskPid: 42, parentTaskPid: 1 });
  // This task's pid is the waiter's context number.
  guest(env, 72, { taskPid: 71, parentTaskPid: 1 });
  const holderFd = await holder.client.open("/flock", { access: "readwrite", create: true });
  const waiterFd = await waiter.client.open("/flock", { access: "readwrite" });
  await holder.client.flock(holderFd, "exclusive");
  const waiting = waiter.client.flock(waiterFd, "exclusive");
  await parkedLockWaiters(env, 1);

  await env.processTable.exitProcess(72);
  await holder.client.flock(holderFd, "unlock");
  await expect(waiting).resolves.toBeUndefined();
});

test("a public handle and a task with the same number are separate POSIX lock owners", async () => {
  const env = await kernelEnv();
  // A public handle runs in context 1 for no task; this guest runs for task 1.
  const task = guest(env, 90, { taskPid: ROOT_CALLER.contextKey, parentTaskPid: 0 });
  const root = await env.engine.openRoot("/", {}, ROOT_CALLER);
  const handle = await root.open("ranges", { access: "readwrite", create: true });
  try {
    await handle.lock({ ...RANGE, start: 0n });
    const fd = await task.client.open("/ranges", { access: "readwrite" });
    await expect(task.client.fcntlLock(fd, { ...RANGE, start: 0n })).rejects.toMatchObject({
      errno: Errno.EAGAIN,
    });
    // The handle's lock names no process, and the task's unlock leaves it in place.
    expect(await lockPid(task.client, fd, 0n)).toBe(0);
    await task.client.fcntlLock(fd, { ...RANGE, start: 0n, type: "unlock" });
    expect(await lockPid(task.client, fd, 0n)).toBe(0);
  } finally {
    await handle.close();
    await root.close();
  }
});

const EXEC_ROUTES = ["page port", "authority lane", "page attach"] as const;
// An embedder identity's locks belong to its context, and its exec successor keeps them too.
const PREDECESSORS = [
  { label: "a task's", task: { taskPid: 31, parentTaskPid: 1 }, lockPid: 31 },
  { label: "an embedder's", task: undefined, lockPid: 0 },
] as const;

/** Stage `62` as `60`'s exec successor over `route`; no request names a task. */
async function stageSuccessor(env: KernelEnv, route: (typeof EXEC_ROUTES)[number], fd: number) {
  if (route === "page port") {
    await env.spawns.handle(
      { type: "spawnFds", sourceContext: 60, childContext: 62, fds: [fd] },
      0,
    );
    return attachSpawned(env, 900, 62, 60, "adopt");
  }
  if (route === "authority lane") {
    const auth = await env.attachAuthority();
    await auth.kernel.stageContext({ parentContext: 60, childContext: 62, sameTask: true });
    return attachSpawned(env, 900, 62, 60, "adopt");
  }
  return attachSpawned(env, 900, 62, 60, "create");
}

for (const route of EXEC_ROUTES)
  for (const predecessorKind of PREDECESSORS)
    test(`${predecessorKind.label} exec successor over the ${route} keeps the locks when the predecessor retires late`, async () => {
      const env = await kernelEnv();
      const predecessor = guest(env, 60, predecessorKind.task);
      const observer = guest(env, 61, { taskPid: 32, parentTaskPid: 1 });
      const fd = await predecessor.client.open("/locks", { access: "readwrite", create: true });
      const observerFd = await observer.client.open("/locks", { access: "readwrite" });
      await predecessor.client.fcntlLock(fd, { ...RANGE, start: 0n });
      expect(await lockPid(observer.client, observerFd, 0n)).toBe(predecessorKind.lockPid);

      const successor = await stageSuccessor(env, route, fd);
      try {
        expect(taskOf(env, 62)).toEqual(taskOf(env, 60));
        // The predecessor's context retires only after the successor runs.
        await env.processTable.exitProcess(60);
        expect(await lockPid(observer.client, observerFd, 0n)).toBe(predecessorKind.lockPid);
        // A lock the successor takes after exec has the same owner.
        const successorFd = await successor.open("/locks", { access: "readwrite" });
        await successor.fcntlLock(successorFd, { ...RANGE, start: 16n });
        expect(await lockPid(observer.client, observerFd, 16n)).toBe(predecessorKind.lockPid);
        // The owner's last context exiting releases both.
        await env.processTable.exitProcess(62);
        expect(await lockPid(observer.client, observerFd, 0n)).toBeUndefined();
        expect(await lockPid(observer.client, observerFd, 16n)).toBeUndefined();
      } finally {
        successor.close();
      }
    });

test("a fork exec resolves in the parent context's active fork child, never by task pid", async () => {
  const env = await kernelEnv();
  const parent = guest(env, 70, { taskPid: 41, parentTaskPid: 1 });
  await parent.client.mkdir("/parent-dir", 0o755);
  await parent.client.mkdir("/child-dir", 0o755);
  await parent.client.mkdir("/other-dir", 0o755);
  await parent.client.chdir("/parent-dir");
  // An unrelated context that runs for the fork child's task, in another directory.
  const unrelated = guest(env, 72, { taskPid: 42, parentTaskPid: 1 });
  await unrelated.client.chdir("/other-dir");

  const auth = await env.attachAuthority();
  const childKey = await auth.kernel.forkEnterChild(parent.laneId, 71, 42);
  await parent.client.chdir("/child-dir");
  const forkCwd = () =>
    env.processTable.withCwdRefForContext({ forkParentContext: 70 }, async (cwd) =>
      decoder.decode(await env.engine.reconstructRetainedDirPath(cwd!)),
    );
  expect(await forkCwd()).toBe("/child-dir");

  // Once the fork child leaves, the parent has none, whatever else runs for its task.
  await env.spawns.handle(
    { type: "forkExitChild", parentLaneId: parent.laneId, childContextKey: childKey, mode: "exit" },
    auth.laneId,
  );
  await expect(forkCwd()).rejects.toMatchObject({ errno: Errno.ESRCH });
  expect(taskOf(env, 72).taskPid).toBe(42);
});

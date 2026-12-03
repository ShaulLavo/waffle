import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors";
import { controlLoad, controlStore } from "../proc/control";
import { directorySlots } from "../proc/directory";
import { readOutcome } from "../proc/outcome";
import { OwnerRequest, OwnerRequestLane } from "../proc/owner/request";
import { SIGNAL_PENDING, SignalDisposition, setSignalDisposition } from "../proc/signals";
import { ProcessErrno, type SpawnRequest } from "../proc/types";
import { WorkerProcessBroker } from "../proc/worker-broker";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client";

const SIGUSR1 = 10;
const SIGTERM = 15;
const unusedCodec = {
  export(): never {
    throw new Error("unused");
  },
  import(): never {
    throw new Error("unused");
  },
  discard() {},
};
const request = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
  ...overrides,
});

/** Page-realm clients over one directory: each runs the owner's turn directly. */
function processTree(identity?: SharedArrayBuffer) {
  const root = createWorkerProcessTransport({ capacity: 32, identity });
  const reserved = new Map<number, WorkerProcessTransport>();
  const messages: WorkerProcessMessage[] = [];
  const clientFor = (transport: WorkerProcessTransport) =>
    new WorkerProcessClient({
      transport,
      descriptors: new DescriptorTable(),
      codec: unusedCodec,
      postMessage(message) {
        messages.push(message);
        if (message.operation === "spawn") reserved.set(message.transport.pid, message.transport);
      },
    });
  const clients = new Map<number, WorkerProcessClient>([[root.pid, clientFor(root)]]);
  const client = (pid: number) => {
    let found = clients.get(pid);
    if (!found) {
      found = clientFor(reserved.get(pid)!);
      clients.set(pid, found);
    }
    return found;
  };
  const spawn = (parent: number, overrides: Partial<SpawnRequest> = {}) =>
    client(parent).spawn(parent, request(overrides));
  const membership = (pid: number) => ({
    pgid: client(root.pid).getpgid(root.pid, pid),
    sid: client(root.pid).getsid(root.pid, pid),
  });
  return { root, reserved, messages, client, spawn, membership };
}

function errno(operation: () => unknown): number | undefined {
  try {
    operation();
  } catch (error) {
    return (error as { errno?: number }).errno;
  }
  return undefined;
}

test("a root leads its own session and group; children inherit both", () => {
  const tree = processTree();
  const root = tree.root.pid;
  expect(tree.membership(root)).toEqual({ pgid: root, sid: root });
  const child = tree.spawn(root);
  expect(tree.membership(child)).toEqual({ pgid: root, sid: root });
  // A session leader, which is also a group leader, cannot start another session.
  expect(tree.client(root).setsid(root)).toBe(-ProcessErrno.PERM);
});

test("setpgid and setsid follow the POSIX error table", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const child = tree.spawn(root);
  const grandchild = tree.spawn(child);
  const own = tree.client(root);
  expect(own.setpgid(root, child, 0)).toBe(0);
  expect(tree.membership(child).pgid).toBe(child);
  // The target group must already exist in the caller's session.
  expect(own.setpgid(root, child, 4242)).toBe(-ProcessErrno.PERM);
  // Only the caller itself or one of its children.
  expect(own.setpgid(root, grandchild, 0)).toBe(-ProcessErrno.SRCH);
  expect(own.setpgid(root, 4242, 0)).toBe(-ProcessErrno.SRCH);
  expect(own.setpgid(root, -1, 0)).toBe(-ProcessErrno.INVAL);
  // A group leader cannot start a session; a non-leader can.
  expect(tree.client(child).setsid(child)).toBe(-ProcessErrno.PERM);
  expect(tree.client(grandchild).setsid(grandchild)).toBe(grandchild);
  expect(tree.membership(grandchild)).toEqual({ pgid: grandchild, sid: grandchild });
  // A child in another session, and a session leader, refuse group changes.
  expect(tree.client(child).setpgid(child, grandchild, child)).toBe(-ProcessErrno.PERM);
  expect(tree.client(grandchild).setpgid(grandchild, 0, 0)).toBe(-ProcessErrno.PERM);
  // A child joins its sibling's group, then the parent's again.
  const sibling = tree.spawn(root);
  expect(own.setpgid(root, sibling, child)).toBe(0);
  expect(tree.membership(sibling).pgid).toBe(child);
  expect(own.setpgid(root, sibling, root)).toBe(0);
  expect(tree.membership(sibling).pgid).toBe(root);
});

test("setpgid on a child is EACCES once its image was replaced, decided in the same turn", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const child = tree.spawn(root);
  const admission = workerProcessState(tree.reserved.get(child)!).imageAdmission;
  // The broker closes the source image (-1) while an exec is staged: not yet replaced.
  controlStore(admission, 0, -1);
  expect(tree.client(root).setpgid(root, child, 0)).toBe(0);
  // Installing the successor publishes generation 2; a failed exec would restore 1.
  controlStore(admission, 0, 2);
  expect(tree.client(root).setpgid(root, child, root)).toBe(-ProcessErrno.ACCES);
  expect(tree.membership(child).pgid).toBe(child);
  // The child itself may still change its own group after exec.
  expect(tree.client(child).setpgid(child, 0, root)).toBe(0);
});

test("spawn attributes take effect in the reservation turn", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const leader = tree.spawn(root, { pgroup: 0 });
  expect(tree.membership(leader)).toEqual({ pgid: leader, sid: root });
  const member = tree.spawn(root, { pgroup: leader });
  expect(tree.membership(member)).toEqual({ pgid: leader, sid: root });
  const session = tree.spawn(root, { setsid: true });
  expect(tree.membership(session)).toEqual({ pgid: session, sid: session });
  // A failed spawn leaves no row, and so no member, behind.
  const before = directorySlots(tree.root.directory).length;
  expect(errno(() => tree.spawn(root, { pgroup: 4242 }))).toBe(ProcessErrno.PERM);
  expect(errno(() => tree.spawn(root, { pgroup: 0, setsid: true }))).toBe(ProcessErrno.PERM);
  expect(errno(() => tree.spawn(root, { pgroup: -1 }))).toBe(ProcessErrno.INVAL);
  // A group from another session cannot be joined.
  expect(errno(() => tree.spawn(root, { pgroup: session }))).toBe(ProcessErrno.PERM);
  expect(directorySlots(tree.root.directory).length).toBe(before);
});

test("threads share their process's membership and move with it", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const child = tree.spawn(root);
  const thread = tree.spawn(child, { processKind: "thread" });
  const threadClient = tree.client(thread);
  expect(threadClient.getpgid(thread, 0)).toBe(root);
  expect(errno(() => tree.spawn(child, { processKind: "thread", pgroup: 0 }))).toBe(
    ProcessErrno.INVAL,
  );
  // A thread acts for its process: setsid moves the process and every thread row together.
  expect(threadClient.setsid(thread)).toBe(child);
  expect(threadClient.getpgid(thread, 0)).toBe(child);
  expect(threadClient.getsid(thread, 0)).toBe(child);
  expect(tree.client(child).getsid(child, 0)).toBe(child);
});

test("a group signal reaches each logical process once, including the sender's own group", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const leader = tree.spawn(root, { pgroup: 0 });
  const member = tree.spawn(root, { pgroup: leader });
  const thread = tree.spawn(member, { processKind: "thread" });
  const outsider = tree.spawn(root);
  for (const pid of [leader, member, thread, outsider])
    setSignalDisposition(
      workerProcessState(tree.reserved.get(pid)!).signals.signalState,
      SIGUSR1,
      SignalDisposition.HANDLE,
    );
  const pending = (pid: number) =>
    (controlLoad(workerProcessState(tree.reserved.get(pid)!).signals.signalState, SIGUSR1) &
      SIGNAL_PENDING) !==
    0;
  // A member signals its own group without owning the job.
  expect(tree.client(member).killGroup(member, 0, SIGUSR1)).toBe(0);
  expect([pending(leader), pending(member), pending(thread), pending(outsider)]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  const notice = tree.messages.findLast((message) => message.operation === "signal");
  expect(notice && "targets" in notice ? notice.targets.toSorted() : []).toEqual(
    [leader, member].toSorted(),
  );
  // Signal zero probes; an empty group is ESRCH.
  expect(tree.client(outsider).killGroup(outsider, leader, 0)).toBe(0);
  expect(tree.client(outsider).killGroup(outsider, 4242, 0)).toBe(-ProcessErrno.SRCH);
  expect(tree.client(outsider).killGroup(outsider, -2, SIGUSR1)).toBe(-ProcessErrno.INVAL);
  // A default-action signal reaches a reserved child before any worker launched it.
  expect(tree.client(root).killGroup(root, leader, SIGTERM)).toBe(0);
  const outcome = readOutcome(workerProcessState(tree.reserved.get(leader)!).signals.outcome);
  expect(outcome).toMatchObject({ kind: "signaled", code: SIGTERM });
});

test("a group signal never targets the runtime root that bounds it", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const child = tree.spawn(root);
  // The child inherited the root's group; signal zero finds the child, not the root.
  expect(tree.client(child).killGroup(child, 0, 0)).toBe(0);
  const lone = processTree();
  expect(lone.client(lone.root.pid).killGroup(lone.root.pid, 0, 0)).toBe(-ProcessErrno.SRCH);
  expect(tree.client(child).killGroup(child, 0, SIGTERM)).toBe(0);
  expect(readOutcome(workerProcessState(tree.root).signals.outcome)).toBeNull();
  expect(readOutcome(workerProcessState(tree.reserved.get(child)!).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGTERM,
  });
});

test("separate runtime roots never see each other's groups", () => {
  // Roots share pid allocation, as one runtime's roots do, so their pids never collide.
  const first = processTree();
  const second = processTree(first.root.identity);
  expect(second.root.pid).not.toBe(first.root.pid);
  const target = first.spawn(first.root.pid, { pgroup: 0 });
  const own = second.client(second.root.pid);
  expect(own.killGroup(second.root.pid, target, 0)).toBe(-ProcessErrno.SRCH);
  expect(own.killGroup(second.root.pid, first.root.pid, 0)).toBe(-ProcessErrno.SRCH);
  expect(errno(() => own.getpgid(second.root.pid, target))).toBe(ProcessErrno.SRCH);
});

test("moving between groups leaves the job, so job waits and kills stay on it", () => {
  const tree = processTree();
  const root = tree.root.pid;
  const child = tree.spawn(root, { job: 0 });
  const own = tree.client(root);
  const job = own.jobOf(child);
  expect(own.setpgid(root, child, 0)).toBe(0);
  expect(own.jobOf(child)).toBe(job);
  expect(tree.membership(child).pgid).toBe(child);
  own.killJob(job, 9);
  expect(readOutcome(workerProcessState(tree.reserved.get(child)!).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
});

test("the request lane claims or cancels one exact request id", () => {
  const lane = new OwnerRequestLane();
  const first = lane.publish(OwnerRequest.SETSID, []);
  expect(() => lane.publish(OwnerRequest.SETSID, [])).toThrow("busy");
  expect(lane.cancel(first)).toBe(true);
  expect(lane.result(first)).toBeUndefined();
  const second = lane.publish(OwnerRequest.SETPGID, [3, 4]);
  expect(second).toBe(first + 1);
  expect(lane.cancel(first)).toBe(false);
});

test("the broker serves a lane only for the registered current image that bound it", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const broker = new WorkerProcessBroker({
    supervisor: () => new Promise(() => {}),
    codec: unusedCodec,
  });
  broker.adoptRoot(root);
  const send = (lane: OwnerRequestLane, transport = root, sender = root.pid) => {
    const id = lane.publish(OwnerRequest.SETSID, []);
    void broker.handle(
      { type: "runtime-proc", operation: "request", transport, lane: lane.buffer, id },
      sender,
    );
    return lane.result(id);
  };
  const lane = new OwnerRequestLane();
  // The root is a session leader: the owner answers EPERM in the same turn.
  expect(send(lane)).toBe(-ProcessErrno.PERM);
  expect(send(lane)).toBe(-ProcessErrno.PERM);
  // One lane per image: another lane from the same image is refused.
  expect(send(new OwnerRequestLane())).toBe(-ProcessErrno.SRCH);
  // A stale or future image generation and a foreign sender are refused.
  expect(send(lane, { ...root, generation: 2 })).toBe(-ProcessErrno.SRCH);
  expect(send(lane, root, root.pid + 1)).toBe(-ProcessErrno.SRCH);
  // A cancelled request is never claimed by a late notice.
  const id = lane.publish(OwnerRequest.SETSID, []);
  expect(lane.cancel(id)).toBe(true);
  void broker.handle(
    { type: "runtime-proc", operation: "request", transport: root, lane: lane.buffer, id },
    root.pid,
  );
  expect(lane.result(id)).toBeUndefined();
  broker.dispose();
});

test("after its first request, an armed lane is served by notify alone", async () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const broker = new WorkerProcessBroker({
    supervisor: () => new Promise(() => {}),
    codec: unusedCodec,
  });
  broker.adoptRoot(root);
  const lane = new OwnerRequestLane();
  const answered = async (id: number) => {
    for (let turn = 0; lane.result(id) === undefined && turn < 1000; turn++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    return lane.result(id);
  };
  const first = lane.publish(OwnerRequest.SETSID, []);
  void broker.handle(
    { type: "runtime-proc", operation: "request", transport: root, lane: lane.buffer, id: first },
    root.pid,
  );
  expect(lane.result(first)).toBe(-ProcessErrno.PERM);
  expect(lane.armed()).toBe(true);
  // A notified request is served without a message.
  const notified = lane.publish(OwnerRequest.SETSID, []);
  lane.ring();
  expect(await answered(notified)).toBe(-ProcessErrno.PERM);
  // The waiter parks on a cancelled request's state and still serves the next one.
  const cancelled = lane.publish(OwnerRequest.SETSID, []);
  expect(lane.cancel(cancelled)).toBe(true);
  lane.ring();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(lane.result(cancelled)).toBeUndefined();
  const next = lane.publish(OwnerRequest.SETPGID, [-1, 0]);
  lane.ring();
  expect(await answered(next)).toBe(-ProcessErrno.INVAL);
  // Dispose releases the waiter, and the guest falls back to posting.
  broker.dispose();
  for (let turn = 0; lane.armed() && turn < 1000; turn++)
    await new Promise((resolve) => setTimeout(resolve, 1));
  expect(lane.armed()).toBe(false);
});

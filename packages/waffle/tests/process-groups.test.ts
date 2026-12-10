import { afterEach, describe, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { createNullDevice } from "../core/devices.js";
import type { FileSystem } from "../core/filesystem.js";
import { ProcessABI, ProcessSignalExit, type ProcessService } from "../proc/abi.js";
import { controlLoad, controlStore } from "../proc/control.js";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryMembershipSequence,
  directorySlots,
  readDirectoryMembership,
  returnDirectoryProcess,
} from "../proc/directory.js";
import { claimOutcome, outcomeWord, readOutcome } from "../proc/outcome.js";
import {
  decodeOwnerRequest,
  decodeOwnerRequestFrame,
  encodeOwnerKillGroup,
  encodeOwnerRequest,
  encodeOwnerSetpgid,
  encodeOwnerSetsid,
  OwnerRequestKind,
  type OwnerRequestBody,
} from "../proc/owner/request-codec.js";
import type { OwnerPageMessage } from "../proc/owner/service.js";
import { deliverOwnerGroupTargets } from "../proc/owner/signals.js";
import { checkedRequest } from "../proc/owner/spawn-validate.js";
import { ExecutableRegistry } from "../proc/registry.js";
import {
  SIGNAL_PENDING,
  SignalDisposition,
  SignalMaskHow,
  changeSignalMask,
  createSignalState,
  setSignalDisposition,
  SignalClaim,
} from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessErrno, Signal, type SpawnRequest } from "../proc/types.js";
import type { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { FakeKernel } from "./fixtures/authority-lane.js";
import { createOwnerHarness, type OwnerHarness } from "./owner-harness.js";

const SIGUSR1 = 10;
const SIGTERM = 15;
const SIGKILL = 9;
const testCodec = {
  export() {
    return { kind: "filesystem", resource: "file", kernelFd: 5 };
  },
  import(): never {
    throw new Error("unused");
  },
  discard() {},
};

const spawnBody = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
  ...overrides,
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function errnoSync(operation: () => unknown): number | undefined {
  try {
    operation();
  } catch (error) {
    return (error as { errno?: number }).errno;
  }
  return undefined;
}

async function errnoAsync(operation: () => Promise<unknown>): Promise<number | undefined> {
  try {
    await operation();
  } catch (error) {
    return (error as { errno?: number }).errno;
  }
  return undefined;
}

interface TreeOptions {
  readonly identity?: SharedArrayBuffer;
  readonly kernel?: FakeKernel;
  readonly onSignalAck?: (
    notice: Extract<OwnerPageMessage, { type: "signal-notice" }>,
    ack: (ok: boolean, errno?: number) => void,
  ) => void;
}

/** Post-C2b process tree backed by the production `ProcessOwnerService` harness. */
function createProcessTree(options: TreeOptions = {}) {
  const root = createWorkerProcessTransport({ capacity: 32, identity: options.identity });
  const notices: Extract<OwnerPageMessage, { type: "signal-notice" }>[] = [];
  const broker = {
    admitSpawned: () => Promise.resolve(),
  } as unknown as WorkerProcessBroker;
  const harness: OwnerHarness = createOwnerHarness({
    broker,
    root,
    kernel: options.kernel,
    acknowledgeSignals: true,
    onSignalNotice: (notice) => notices.push(notice),
    onSignalAck: options.onSignalAck,
  });
  harness.hold();
  cleanup.push(() => harness.dispose());

  const transports = new Map<number, WorkerProcessTransport>([[root.pid, root]]);
  const descriptorsByPid = new Map<number, DescriptorTable>();
  const clients = new Map<number, WorkerProcessClient>();
  const clientFor = (transport: WorkerProcessTransport): WorkerProcessClient => {
    const channel = harness.channel(transport);
    const descriptors = new DescriptorTable();
    descriptorsByPid.set(transport.pid, descriptors);
    cleanup.push(() => descriptors.dispose());
    return new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec: testCodec,
      processOwner: channel,
      postMessage() {},
    });
  };
  clients.set(root.pid, clientFor(root));

  const openVfsFd = (pid: number): number => {
    client(pid);
    return descriptorsByPid.get(pid)!.open(createNullDevice(), 0n, 0n);
  };

  const transport = (pid: number): WorkerProcessTransport => {
    let found = transports.get(pid);
    if (!found) {
      found = harness.transport(pid);
      transports.set(pid, found);
    }
    return found;
  };
  const client = (pid: number): WorkerProcessClient => {
    let found = clients.get(pid);
    if (!found) {
      found = clientFor(transport(pid));
      clients.set(pid, found);
    }
    return found;
  };
  const spawn = async (parent: number, overrides: Partial<SpawnRequest> = {}) => {
    const pid = await client(parent).spawnAsync(parent, spawnBody(overrides));
    transport(pid);
    return pid;
  };
  const membership = (pid: number) => ({
    pgid: client(root.pid).getpgid(root.pid, pid),
    sid: client(root.pid).getsid(root.pid, pid),
  });
  return { root, harness, notices, transport, client, clientFor, spawn, membership, openVfsFd };
}

test("a root leads its own session and group; children inherit both", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  expect(tree.membership(root)).toEqual({ pgid: root, sid: root });
  const child = await tree.spawn(root);
  expect(tree.membership(child)).toEqual({ pgid: root, sid: root });
  // A session leader, which is also a group leader, cannot start another session.
  expect(await tree.client(root).setsidAsync(root)).toBe(-ProcessErrno.PERM);
});

test("setpgid and setsid follow the POSIX error table", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root);
  const grandchild = await tree.spawn(child);
  const own = tree.client(root);
  expect(await own.setpgidAsync(root, child, 0)).toBe(0);
  expect(tree.membership(child).pgid).toBe(child);
  // The target group must already exist in the caller's session.
  expect(await own.setpgidAsync(root, child, 4242)).toBe(-ProcessErrno.PERM);
  // Only the caller itself or one of its children.
  expect(await own.setpgidAsync(root, grandchild, 0)).toBe(-ProcessErrno.SRCH);
  expect(await own.setpgidAsync(root, 4242, 0)).toBe(-ProcessErrno.SRCH);
  expect(await own.setpgidAsync(root, -1, 0)).toBe(-ProcessErrno.INVAL);
  // A group leader cannot start a session; a non-leader can.
  expect(await tree.client(child).setsidAsync(child)).toBe(-ProcessErrno.PERM);
  expect(await tree.client(grandchild).setsidAsync(grandchild)).toBe(grandchild);
  expect(tree.membership(grandchild)).toEqual({ pgid: grandchild, sid: grandchild });
  // A child in another session, and a session leader, refuse group changes.
  expect(await tree.client(child).setpgidAsync(child, grandchild, child)).toBe(-ProcessErrno.PERM);
  expect(await tree.client(grandchild).setpgidAsync(grandchild, 0, 0)).toBe(-ProcessErrno.PERM);
  // A child joins its sibling's group, then the parent's again.
  const sibling = await tree.spawn(root);
  expect(await own.setpgidAsync(root, sibling, child)).toBe(0);
  expect(tree.membership(sibling).pgid).toBe(child);
  expect(await own.setpgidAsync(root, sibling, root)).toBe(0);
  expect(tree.membership(sibling).pgid).toBe(root);
});

test("setpgid on a child is EACCES after exec-commit even before generation 2 installs", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root);
  const childTransport = tree.transport(child);
  const admission = workerProcessState(childTransport).imageAdmission;

  // Closing the source image (-1) while an exec is staged is not yet committed: setpgid succeeds.
  controlStore(admission, 0, -1);
  expect(await tree.client(root).setpgidAsync(root, child, 0)).toBe(0);
  expect(tree.membership(child).pgid).toBe(child);

  // Committing exec on the owner while imageAdmission is still -1 makes parent setpgid EACCES.
  tree.harness.service!.handle({
    type: "exec-commit",
    id: 1,
    root: 1,
    slot: childTransport.slot,
    pid: child,
    generation: 1,
    contextKey: 0,
  });
  expect(await tree.client(root).setpgidAsync(root, child, root)).toBe(-ProcessErrno.ACCES);
  expect(tree.membership(child).pgid).toBe(child);

  // Installing generation 2 keeps parent setpgid EACCES; the child's successor image may still move.
  controlStore(admission, 0, 2);
  expect(await tree.client(root).setpgidAsync(root, child, root)).toBe(-ProcessErrno.ACCES);
  const successor = tree.clientFor({ ...childTransport, generation: 2 });
  expect(await successor.setpgidAsync(child, 0, root)).toBe(0);
  expect(tree.membership(child).pgid).toBe(root);
});

test("execCommitted lives on the directory row and resets when a child dies post-commit without gen 2", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const first = await tree.spawn(root);
  const firstTransport = tree.transport(first);
  const firstState = workerProcessState(firstTransport);
  expect(controlLoad(firstState.execCommitted)).toBe(0);

  controlStore(firstState.imageAdmission, 0, -1);
  tree.harness.service!.handle({
    type: "exec-commit",
    id: 1,
    root: 1,
    slot: firstTransport.slot,
    pid: first,
    generation: 1,
    contextKey: 0,
  });
  expect(controlLoad(firstState.execCommitted)).toBe(1);
  expect(await tree.client(root).setpgidAsync(root, first, 0)).toBe(-ProcessErrno.ACCES);

  // Child dies after exec-commit without ever registering generation 2; reap frees its slot.
  claimOutcome(firstState.signals.outcome, { kind: "signaled", code: SIGTERM });
  returnDirectoryProcess(firstTransport);
  confirmDirectoryProcess(firstTransport);
  collectDirectoryProcess(firstTransport);

  // A new child reusing the lowest free slot starts clean (execCommitted === 0).
  const second = await tree.spawn(root);
  const secondTransport = tree.transport(second);
  expect(secondTransport.slot).toBe(firstTransport.slot);
  expect(controlLoad(workerProcessState(secondTransport).execCommitted)).toBe(0);
  expect(await tree.client(root).setpgidAsync(root, second, 0)).toBe(0);
  expect(tree.membership(second).pgid).toBe(second);
});

test("spawn attributes take effect in the reservation turn", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const leader = await tree.spawn(root, { pgroup: 0 });
  expect(tree.membership(leader)).toEqual({ pgid: leader, sid: root });
  const member = await tree.spawn(root, { pgroup: leader });
  expect(tree.membership(member)).toEqual({ pgid: leader, sid: root });
  const session = await tree.spawn(root, { setsid: true });
  expect(tree.membership(session)).toEqual({ pgid: session, sid: session });

  // A failed spawn leaves no row, and so no member, behind.
  const before = directorySlots(tree.root.directory).length;
  expect(await errnoAsync(() => tree.spawn(root, { pgroup: 4242 }))).toBe(ProcessErrno.PERM);
  expect(await errnoAsync(() => tree.spawn(root, { pgroup: 0, setsid: true }))).toBe(
    ProcessErrno.PERM,
  );
  expect(await errnoAsync(() => tree.spawn(root, { pgroup: -1 }))).toBe(ProcessErrno.INVAL);
  // A group from another session cannot be joined.
  expect(await errnoAsync(() => tree.spawn(root, { pgroup: session }))).toBe(ProcessErrno.PERM);
  expect(directorySlots(tree.root.directory).length).toBe(before);
});

test("threads share their process's membership and move with it", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root);
  const thread = await tree.spawn(child, { processKind: "thread" });
  const threadClient = tree.client(thread);
  expect(threadClient.getpgid(thread, 0)).toBe(root);
  expect(await errnoAsync(() => tree.spawn(child, { processKind: "thread", pgroup: 0 }))).toBe(
    ProcessErrno.INVAL,
  );
  expect(await errnoAsync(() => tree.spawn(child, { processKind: "thread", setsid: true }))).toBe(
    ProcessErrno.INVAL,
  );
  // A thread acts for its process: setsid moves the process and every thread row together.
  expect(await threadClient.setsidAsync(thread)).toBe(child);
  expect(threadClient.getpgid(thread, 0)).toBe(child);
  expect(threadClient.getsid(thread, 0)).toBe(child);
  expect(tree.client(child).getsid(child, 0)).toBe(child);
});

test("a group signal reaches each logical process once, including the sender's own group", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const leader = await tree.spawn(root, { pgroup: 0 });
  const member = await tree.spawn(root, { pgroup: leader });
  const thread = await tree.spawn(member, { processKind: "thread" });
  const outsider = await tree.spawn(root);
  for (const pid of [leader, member, thread, outsider]) {
    setSignalDisposition(
      workerProcessState(tree.transport(pid)).signals.signalState,
      SIGUSR1,
      SignalDisposition.HANDLE,
    );
  }
  const pending = (pid: number) =>
    (controlLoad(workerProcessState(tree.transport(pid)).signals.signalState, SIGUSR1) &
      SIGNAL_PENDING) !==
    0;

  // A member signals its own group without owning the job.
  expect(await tree.client(member).killGroupAsync(member, 0, SIGUSR1)).toBe(0);
  expect([pending(leader), pending(member), pending(thread), pending(outsider)]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  const handledNotice = tree.notices.at(-1);
  expect(handledNotice?.pids.toSorted((a, b) => a - b)).toEqual(
    [leader, member].toSorted((a, b) => a - b),
  );
  expect(handledNotice?.fatalPids).toEqual([]);
  // Signal zero probes; an empty group is ESRCH.
  expect(await tree.client(outsider).killGroupAsync(outsider, leader, 0)).toBe(0);
  expect(await tree.client(outsider).killGroupAsync(outsider, 4242, 0)).toBe(-ProcessErrno.SRCH);
  expect(await tree.client(outsider).killGroupAsync(outsider, -2, SIGUSR1)).toBe(
    -ProcessErrno.INVAL,
  );
  // A default-action fatal signal reaches a reserved child before any worker launched it.
  expect(await tree.client(root).killGroupAsync(root, leader, SIGTERM)).toBe(0);
  expect(readOutcome(workerProcessState(tree.transport(leader)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGTERM,
  });
  expect(readOutcome(workerProcessState(tree.transport(member)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGTERM,
  });
});

test("a group SIGKILL immediately after Turn C reconciles via signal-notice and kills reserved children", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const leader = await tree.spawn(root, { pgroup: 0 });
  const member = await tree.spawn(root, { pgroup: leader });
  const beforeNotices = tree.notices.length;
  expect(await tree.client(root).killGroupAsync(root, leader, SIGKILL)).toBe(0);
  expect(readOutcome(workerProcessState(tree.transport(leader)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGKILL,
  });
  expect(readOutcome(workerProcessState(tree.transport(member)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGKILL,
  });
  const killNotice = tree.notices[beforeNotices];
  expect(killNotice?.signal).toBe(Signal.SIGKILL);
  expect(killNotice?.pids.toSorted((a, b) => a - b)).toEqual(
    [leader, member].toSorted((a, b) => a - b),
  );
  expect(killNotice?.fatalPids.toSorted((a, b) => a - b)).toEqual(
    [leader, member].toSorted((a, b) => a - b),
  );
  expect(killNotice?.ack).toBeDefined();
});

test("group SIGKILL and fatal catchable signals retire typed threads in independent jobs", async () => {
  // Variant A: live main row + reserved/running typed thread in an independent job (SIGKILL).
  const treeKill = createProcessTree();
  const rootKill = treeKill.root.pid;
  const mainKill = await treeKill.spawn(rootKill, { pgroup: 0 });
  const threadKill = await treeKill.spawn(mainKill, { processKind: "thread", job: -1 });
  const beforeKillNotices = treeKill.notices.length;
  expect(await treeKill.client(rootKill).killGroupAsync(rootKill, mainKill, SIGKILL)).toBe(0);
  expect(
    readOutcome(workerProcessState(treeKill.transport(mainKill)).signals.outcome),
  ).toMatchObject({ kind: "signaled", code: SIGKILL });
  expect(
    readOutcome(workerProcessState(treeKill.transport(threadKill)).signals.outcome),
  ).toMatchObject({ kind: "signaled", code: SIGKILL });
  const killNotice = treeKill.notices[beforeKillNotices];
  expect(killNotice?.pids.toSorted((a, b) => a - b)).toEqual(
    [mainKill, threadKill].toSorted((a, b) => a - b),
  );
  expect(killNotice?.fatalPids.toSorted((a, b) => a - b)).toEqual(
    [mainKill, threadKill].toSorted((a, b) => a - b),
  );
  expect(killNotice?.ack).toBeDefined();

  // Variant B: live main row + typed thread in an independent job (fatal catchable SIGTERM).
  const treeTerm = createProcessTree();
  const rootTerm = treeTerm.root.pid;
  const mainTerm = await treeTerm.spawn(rootTerm, { pgroup: 0 });
  const threadTerm = await treeTerm.spawn(mainTerm, { processKind: "thread", job: -1 });
  // Even if the thread row has SIGTERM handled, fatal termination of the logical process retires it.
  setSignalDisposition(
    workerProcessState(treeTerm.transport(threadTerm)).signals.signalState,
    SIGTERM,
    SignalDisposition.HANDLE,
  );
  const beforeTermNotices = treeTerm.notices.length;
  expect(await treeTerm.client(rootTerm).killGroupAsync(rootTerm, mainTerm, SIGTERM)).toBe(0);
  expect(
    readOutcome(workerProcessState(treeTerm.transport(mainTerm)).signals.outcome),
  ).toMatchObject({ kind: "signaled", code: SIGTERM });
  expect(
    readOutcome(workerProcessState(treeTerm.transport(threadTerm)).signals.outcome),
  ).toMatchObject({ kind: "signaled", code: SIGTERM });
  const termNotice = treeTerm.notices[beforeTermNotices];
  expect(termNotice?.pids.toSorted((a, b) => a - b)).toEqual(
    [mainTerm, threadTerm].toSorted((a, b) => a - b),
  );
  expect(termNotice?.fatalPids.toSorted((a, b) => a - b)).toEqual(
    [mainTerm, threadTerm].toSorted((a, b) => a - b),
  );
  expect(termNotice?.ack).toBeDefined();
});

test("group signals prefer a running thread over an unreaped exited main row and retire it", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const main = await tree.spawn(root, { pgroup: 0 });
  const threadA = await tree.spawn(main, { processKind: "thread", job: -1 });
  const threadB = await tree.spawn(main, { processKind: "thread", job: -1 });
  // Main row has exited and sits unreaped while both typed threads remain running.
  claimOutcome(workerProcessState(tree.transport(main)).signals.outcome, {
    kind: "exited",
    code: 0,
  });

  // Handled catchable signal picks a running thread (not the zombie main) and stays deduplicated.
  for (const pid of [threadA, threadB]) {
    setSignalDisposition(
      workerProcessState(tree.transport(pid)).signals.signalState,
      SIGUSR1,
      SignalDisposition.HANDLE,
    );
  }
  const hasUsr1 = (pid: number) =>
    (controlLoad(workerProcessState(tree.transport(pid)).signals.signalState, SIGUSR1) &
      SIGNAL_PENDING) !==
    0;
  expect(await tree.client(root).killGroupAsync(root, main, SIGUSR1)).toBe(0);
  expect(Number(hasUsr1(threadA)) + Number(hasUsr1(threadB))).toBe(1);

  // Group SIGKILL retires BOTH running threads and reports them in fatalPids/signal-notice.
  const beforeNotices = tree.notices.length;
  expect(await tree.client(root).killGroupAsync(root, main, SIGKILL)).toBe(0);
  expect(readOutcome(workerProcessState(tree.transport(main)).signals.outcome)).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(readOutcome(workerProcessState(tree.transport(threadA)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGKILL,
  });
  expect(readOutcome(workerProcessState(tree.transport(threadB)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGKILL,
  });
  const notice = tree.notices[beforeNotices];
  expect(notice?.fatalPids.toSorted((a, b) => a - b)).toEqual(
    [threadA, threadB].toSorted((a, b) => a - b),
  );
  expect(notice?.pids).toContain(threadA);
  expect(notice?.pids).toContain(threadB);
  expect(notice?.ack).toBeDefined();
});

test("start-failed rows are excluded from getpgid/getsid while keeping wait status, and getsid(-1) is ESRCH", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const own = tree.client(root);

  // Negative PID split: POSIX permits EINVAL for getpgid(-1), while getsid(-1) is ESRCH.
  expect(errnoSync(() => own.getpgid(root, -1))).toBe(ProcessErrno.INVAL);
  expect(errnoSync(() => own.getsid(root, -1))).toBe(ProcessErrno.SRCH);

  // An in-flight reserved child is visible to getpgid, getsid, and kill_group(0).
  const child = await tree.spawn(root, { pgroup: 0 });
  expect(own.getpgid(root, child)).toBe(child);
  expect(own.getsid(root, child)).toBe(root);
  expect(await own.killGroupAsync(root, child, 0)).toBe(0);

  // Once marked start-failed (and left uncollected/waitable), membership queries match kill_group: ESRCH.
  const childState = workerProcessState(tree.transport(child));
  claimOutcome(childState.signals.outcome, { kind: "start-failed", code: 2 });
  expect(errnoSync(() => own.getpgid(root, child))).toBe(ProcessErrno.SRCH);
  expect(errnoSync(() => own.getsid(root, child))).toBe(ProcessErrno.SRCH);
  expect(await own.killGroupAsync(root, child, 0)).toBe(-ProcessErrno.SRCH);
  // Wait/start-status remains intact for the parent to observe and reap.
  expect(readOutcome(childState.signals.outcome)).toMatchObject({
    kind: "start-failed",
    error: "ENOENT",
  });
  expect(own.startStatus(root, child)).toBe(44);
});

test("directory seqlock prevents shared readers from observing a half-applied setsid mutation", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root);
  const childState = workerProcessState(tree.transport(child));
  const seq = directoryMembershipSequence(tree.root.directory);

  // Deterministic interleaving: hold writer mid-setsid (odd seqlock, new pgid stored, old sid still there).
  Atomics.add(seq, 0, 1);
  controlStore(childState.membership, 0, child);
  let spins = 0;
  const observed = readDirectoryMembership(
    tree.root.directory,
    () => ({
      pgid: controlLoad(childState.membership, 0),
      sid: controlLoad(childState.membership, 1),
    }),
    () => {
      spins++;
      if (spins === 1) {
        // Complete the second store and release the seqlock.
        controlStore(childState.membership, 1, child);
        Atomics.add(seq, 0, 1);
      }
    },
  );
  expect(spins).toBe(1);
  expect(observed).toEqual({ pgid: child, sid: child });

  // Cross-thread seqlock test: the writer holds the seqlock odd after writing pgid and blocks
  // on gate[1] until the reader's retry hook observes the odd sequence and releases it. gate[2]
  // is written BEFORE evening the sequence so a fast reader can never race ahead of it.
  const second = await tree.spawn(root);
  const secondState = workerProcessState(tree.transport(second));
  const gate = new SharedArrayBuffer(12);
  const gateWords = new Int32Array(gate);
  const workerSource = `
    self.onmessage = ({ data }) => {
      const seq = new Int32Array(data.directory, 0, 1);
      const row = new BigInt64Array(data.directory, data.membershipOffset, 2);
      const gate = new Int32Array(data.gate);
      const pack = (id, value) => (BigInt(id) << 32n) | BigInt(value >>> 0);
      Atomics.add(seq, 0, 1);
      Atomics.store(row, 0, pack(data.pid, data.pid));
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      Atomics.wait(gate, 1, 0, 5000);
      Atomics.store(row, 1, pack(data.pid, data.pid));
      Atomics.store(gate, 2, 1);
      Atomics.add(seq, 0, 1);
      self.postMessage("done");
    };
  `;
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  const writer = new Worker(url, { type: "module" });
  const done = Promise.withResolvers<void>();
  writer.onmessage = () => done.resolve();
  try {
    writer.postMessage({
      directory: tree.root.directory,
      membershipOffset: secondState.membership.byteOffset,
      pid: second,
      gate,
    });
    // Wait until writer is paused mid-setsid (odd seqlock, new pgid written, old sid still intact).
    Atomics.wait(gateWords, 0, 0, 5000);
    expect(Atomics.load(gateWords, 0)).toBe(1);
    let retries = 0;
    const crossObserved = readDirectoryMembership(
      tree.root.directory,
      () => ({
        pgid: controlLoad(secondState.membership, 0),
        sid: controlLoad(secondState.membership, 1),
      }),
      () => {
        retries++;
        if (Atomics.compareExchange(gateWords, 1, 0, 1) === 0) Atomics.notify(gateWords, 1);
      },
    );
    expect(retries).toBeGreaterThan(0);
    expect(Atomics.load(gateWords, 1)).toBe(1);
    expect(Atomics.load(gateWords, 2)).toBe(1);
    expect(crossObserved).toEqual({ pgid: second, sid: second });
    expect(tree.client(root).getpgid(root, second)).toBe(second);
    expect(tree.client(root).getsid(root, second)).toBe(second);
    await done.promise;
  } finally {
    writer.terminate();
    URL.revokeObjectURL(url);
  }
});

test("failed unrelated pre-turn sweep signal-ack never turns committed setpgid/setsid into EIO", async () => {
  const heldAcks: {
    readonly notice: Extract<OwnerPageMessage, { type: "signal-notice" }>;
    readonly ack: (ok: boolean, errno?: number) => void;
  }[] = [];
  const tree = createProcessTree({
    onSignalAck: (notice, ack) => {
      heldAcks.push({ notice, ack });
    },
  });
  const root = tree.root.pid;

  // Scenario 1: committed setpgid survives a failed ack for an unrelated swept caller-fatal job.
  const doomedOwner1 = await tree.spawn(root);
  const doomedChild1 = await tree.spawn(doomedOwner1, { job: -1, jobLifetime: "caller-fatal" });
  const mover1 = await tree.spawn(root);
  claimOutcome(workerProcessState(tree.transport(doomedOwner1)).signals.outcome, {
    kind: "signaled",
    code: SIGKILL,
  });

  const pendingSetpgid = tree.client(root).setpgidAsync(root, mover1, 0);
  await tree.harness.settle();
  expect(heldAcks).toHaveLength(1);
  expect(heldAcks[0]!.notice.fatalPids).toContain(doomedChild1);
  // Membership is already committed while the unrelated sweep ack is still held.
  expect(tree.membership(mover1)).toEqual({ pgid: mover1, sid: root });
  // Fail the unrelated sweep ack with EIO (29): setpgid must still return committed 0.
  heldAcks.shift()!.ack(false, 29);
  expect(await pendingSetpgid).toBe(0);
  expect(tree.membership(mover1)).toEqual({ pgid: mover1, sid: root });

  // Scenario 2: committed setsid survives a failed ack for an unrelated swept caller-fatal job.
  const doomedOwner2 = await tree.spawn(root);
  const doomedChild2 = await tree.spawn(doomedOwner2, { job: -1, jobLifetime: "caller-fatal" });
  const mover2 = await tree.spawn(root);
  claimOutcome(workerProcessState(tree.transport(doomedOwner2)).signals.outcome, {
    kind: "signaled",
    code: SIGKILL,
  });

  const pendingSetsid = tree.client(mover2).setsidAsync(mover2);
  await tree.harness.settle();
  expect(heldAcks).toHaveLength(1);
  expect(heldAcks[0]!.notice.fatalPids).toContain(doomedChild2);
  expect(tree.membership(mover2)).toEqual({ pgid: mover2, sid: mover2 });
  heldAcks.shift()!.ack(false, 29);
  expect(await pendingSetsid).toBe(mover2);
  expect(tree.membership(mover2)).toEqual({ pgid: mover2, sid: mover2 });
});

test("a group signal never targets the runtime root that bounds it", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root);
  // The child inherited the root's group; signal zero finds the child, not the root.
  expect(await tree.client(child).killGroupAsync(child, 0, 0)).toBe(0);
  const lone = createProcessTree();
  expect(await lone.client(lone.root.pid).killGroupAsync(lone.root.pid, 0, 0)).toBe(
    -ProcessErrno.SRCH,
  );
  expect(await tree.client(child).killGroupAsync(child, 0, SIGTERM)).toBe(0);
  expect(readOutcome(workerProcessState(tree.root).signals.outcome)).toBeNull();
  expect(readOutcome(workerProcessState(tree.transport(child)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGTERM,
  });
});

test("separate runtime roots never see each other's groups", async () => {
  // Roots share pid allocation, as one runtime's roots do, so their pids never collide.
  const first = createProcessTree();
  const second = createProcessTree({ identity: first.root.identity });
  expect(second.root.pid).not.toBe(first.root.pid);
  const target = await first.spawn(first.root.pid, { pgroup: 0 });
  const own = second.client(second.root.pid);
  expect(await own.killGroupAsync(second.root.pid, target, 0)).toBe(-ProcessErrno.SRCH);
  expect(await own.killGroupAsync(second.root.pid, first.root.pid, 0)).toBe(-ProcessErrno.SRCH);
  expect(errnoSync(() => own.getpgid(second.root.pid, target))).toBe(ProcessErrno.SRCH);
});

test("moving between groups leaves the job, so job waits and kills stay on it", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const child = await tree.spawn(root, { job: 0 });
  const own = tree.client(root);
  const job = own.jobOf(child);
  expect(await own.setpgidAsync(root, child, 0)).toBe(0);
  expect(own.jobOf(child)).toBe(job);
  expect(tree.membership(child).pgid).toBe(child);
  await own.killJobAsync(job, SIGKILL);
  expect(readOutcome(workerProcessState(tree.transport(child)).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: SIGKILL,
  });
});

describe("Addendum C R1 #1 interleavings during SPAWN_FDS", () => {
  test("Turn C re-checks target pgroup after SPAWN_FDS and rolls back cleanly if group emptied", async () => {
    const parked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const exitedContextKeys: number[] = [];
    const kernel: FakeKernel = {
      async spawnFds(_parentPid, _childPid, fds) {
        // Every spawn stages its context; only the spawn under test carries descriptors.
        if (fds.length > 0) {
          parked.resolve();
          await release.promise;
        }
        return Array.from(fds);
      },
      async exitProcess(pid) {
        exitedContextKeys.push(pid);
      },
    };
    const tree = createProcessTree({ kernel });
    const root = tree.root.pid;
    const leader = await tree.spawn(root, { pgroup: 0 });
    const sibling = await tree.spawn(root);
    const probe = await tree.spawn(root);
    const fd = tree.openVfsFd(sibling);
    const leaderTransport = tree.transport(leader);
    const slotsBefore = directorySlots(tree.root.directory).length;

    // Start spawning a child into `leader`'s group; it passes Turn P and parks in SPAWN_FDS.
    const pendingSpawn = tree
      .client(sibling)
      .spawnAsync(sibling, spawnBody({ pgroup: leader, fds: [{ parent: fd, child: 3 }] }));
    await parked.promise;

    // While Turn P is parked and `leader`'s group still exists, a non-session-leader can join it.
    expect(await tree.client(probe).setpgidAsync(probe, 0, leader)).toBe(0);
    expect(tree.membership(probe).pgid).toBe(leader);
    expect(await tree.client(probe).setpgidAsync(probe, 0, root)).toBe(0);

    // Now finish and reap `leader` (the group's last member) while Turn P remains parked.
    claimOutcome(workerProcessState(leaderTransport).signals.outcome, { kind: "exited", code: 0 });
    returnDirectoryProcess(leaderTransport);
    confirmDirectoryProcess(leaderTransport);
    collectDirectoryProcess(leaderTransport);
    expect(await tree.client(probe).setpgidAsync(probe, 0, leader)).toBe(-ProcessErrno.PERM);
    expect(await tree.client(probe).killGroupAsync(probe, leader, 0)).toBe(-ProcessErrno.SRCH);

    // Release SPAWN_FDS: Turn C re-validates, fails EPERM, and rolls back the child's kernel process.
    release.resolve();
    expect(await errnoAsync(() => pendingSpawn)).toBe(ProcessErrno.PERM);
    await tree.harness.settle();
    expect(exitedContextKeys.length).toBe(1);
    expect(directorySlots(tree.root.directory).length).toBe(slotsBefore - 1);
  });

  test("inherited spawn picks up parent's new group when parent moves during SPAWN_FDS", async () => {
    const parked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const kernel: FakeKernel = {
      async spawnFds(_parentPid, _childPid, fds) {
        // Every spawn stages its context; only the spawn under test carries descriptors.
        if (fds.length > 0) {
          parked.resolve();
          await release.promise;
        }
        return Array.from(fds);
      },
      async exitProcess() {},
    };
    const tree = createProcessTree({ kernel });
    const root = tree.root.pid;
    const parent = await tree.spawn(root);
    const fd = tree.openVfsFd(parent);

    // Parent starts an inherited spawn that parks in SPAWN_FDS.
    const pendingSpawn = tree
      .client(parent)
      .spawnAsync(parent, spawnBody({ fds: [{ parent: fd, child: 3 }] }));
    await parked.promise;

    // While parked, root moves `parent` into its own new process group.
    expect(await tree.client(root).setpgidAsync(root, parent, 0)).toBe(0);
    expect(tree.membership(parent)).toEqual({ pgid: parent, sid: root });

    // Release SPAWN_FDS: Turn C reads `parent`'s current pgid/sid and reserves the child in it.
    release.resolve();
    const child = await pendingSpawn;
    expect(tree.membership(child)).toEqual({ pgid: parent, sid: root });
  });
});

describe("owner request codec for process groups and sessions", () => {
  const baseBody = (overrides: Partial<OwnerRequestBody> = {}): OwnerRequestBody => ({
    executable: "/bin/sh",
    argv: ["sh"],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
    bindings: [],
    resources: [],
    launchData: false,
    ...overrides,
  });

  test("the owner enables launch data only for the literal true", () => {
    for (const [launchData, expected] of [
      [true, true],
      [false, false],
      [1, false],
      ["true", false],
    ] as const) {
      expect(checkedRequest({ ...baseBody(), launchData }).launchData).toBe(expected);
    }
  });

  test("round-trips pgroup and setsid on SPAWN frames and rejects malformed values", () => {
    const withPgroup = baseBody({ pgroup: 0 });
    expect(decodeOwnerRequest(encodeOwnerRequest(withPgroup))).toEqual(withPgroup);
    const withExisting = baseBody({ pgroup: 42 });
    expect(decodeOwnerRequest(encodeOwnerRequest(withExisting))).toEqual(withExisting);
    const withSetsid = baseBody({ setsid: true });
    expect(decodeOwnerRequest(encodeOwnerRequest(withSetsid))).toEqual(withSetsid);
    const encoded = encodeOwnerRequest(withExisting);
    expect(errnoSync(() => decodeOwnerRequest(encoded.slice(0, encoded.byteLength - 1)))).toBe(
      ProcessErrno.INVAL,
    );
    expect(errnoSync(() => encodeOwnerRequest(baseBody({ pgroup: -1 })))).toBe(ProcessErrno.INVAL);
    expect(errnoSync(() => encodeOwnerRequest(baseBody({ pgroup: 1.5 })))).toBe(ProcessErrno.INVAL);
  });

  test("round-trips SETPGID, SETSID and KILL_GROUP frames and rejects truncated or trailing bytes", () => {
    const setpgid = encodeOwnerSetpgid(7, 0);
    expect(decodeOwnerRequestFrame(setpgid)).toEqual({
      kind: OwnerRequestKind.SETPGID,
      pid: 7,
      pgid: 0,
    });
    const setsid = encodeOwnerSetsid();
    expect(decodeOwnerRequestFrame(setsid)).toEqual({ kind: OwnerRequestKind.SETSID });
    const killGroup = encodeOwnerKillGroup(11, SIGTERM);
    expect(decodeOwnerRequestFrame(killGroup)).toEqual({
      kind: OwnerRequestKind.KILL_GROUP,
      pgid: 11,
      signal: SIGTERM,
    });

    for (const frame of [setpgid, setsid, killGroup]) {
      expect(errnoSync(() => decodeOwnerRequestFrame(frame.slice(0, frame.byteLength - 1)))).toBe(
        ProcessErrno.INVAL,
      );
      const padded = new Uint8Array(frame.byteLength + 1);
      padded.set(frame);
      expect(errnoSync(() => decodeOwnerRequestFrame(padded))).toBe(ProcessErrno.INVAL);
    }
  });
});

test("ProcessABI returns -ENOSYS for all five group/session imports when ProcessService omits them", () => {
  const descriptors = new DescriptorTable();
  cleanup.push(() => descriptors.dispose());
  const memory = new WebAssembly.Memory({ initial: 1 });
  const abi = new ProcessABI({
    pid: 7,
    processIdentity: { pid: 7, parentPid: 1 },
    memory,
    descriptors,
    fs: {} as unknown as FileSystem,
    service: {} as unknown as ProcessService,
    signals: {
      signalState: createSignalState(),
      interrupt: new Int32Array(new SharedArrayBuffer(4)),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
      outcome: outcomeWord(),
    },
    wake: new Int32Array(new SharedArrayBuffer(4)),
  });
  expect(abi.imports.setpgid!(0, 0)).toBe(-52);
  expect(abi.imports.setsid!()).toBe(-52);
  expect(abi.imports.getpgid!(0)).toBe(-52);
  expect(abi.imports.getsid!(0)).toBe(-52);
  expect(abi.imports.kill_group!(0, 0)).toBe(-52);
});

test("pending group signal taking fatal default later retires sibling threads, revokes pipes, and tears down host", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const runPendingDefaultCase = async (mode: "restore-default" | "unblock") => {
    const main = await tree.spawn(root, { pgroup: 0 });
    const thread = await tree.spawn(main, { processKind: "thread", job: -1 });
    const mainTransport = tree.transport(main);
    const threadTransport = tree.transport(thread);
    const mainState = workerProcessState(mainTransport);
    const threadState = workerProcessState(threadTransport);

    if (mode === "restore-default") {
      setSignalDisposition(mainState.signals.signalState, SIGTERM, SignalDisposition.HANDLE);
    } else {
      changeSignalMask(
        mainState.signals.signalState,
        SignalMaskHow.BLOCK,
        1n << BigInt(SIGTERM - 1),
      );
    }
    // Keep a handler on the sibling thread too; process termination must bypass it.
    setSignalDisposition(threadState.signals.signalState, SIGTERM, SignalDisposition.HANDLE);

    // Queue group SIGTERM onto main: neither row is killed yet while handled/blocked.
    expect(await tree.client(root).killGroupAsync(root, main, SIGTERM)).toBe(0);
    expect(readOutcome(mainState.signals.outcome)).toBeNull();
    expect(readOutcome(threadState.signals.outcome)).toBeNull();

    // Wire a guest client with revocation tracking + exit notices, and a real ProcessSupervisor.
    const revokedPids: number[] = [];
    const exitTargets: number[][] = [];
    const descriptors = new DescriptorTable();
    cleanup.push(() => descriptors.dispose());
    // Omit the in-thread OwnerHarness channel because `abi` runs synchronously on the test thread.
    const mainClient = new WorkerProcessClient({
      transport: mainTransport,
      descriptors,
      codec: testCodec,
      revokeProcess: (targetPid) => revokedPids.push(targetPid),
      postMessage: (message) => {
        if (message.operation === "exit" && message.targets) exitTargets.push(message.targets);
      },
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const abi = new ProcessABI({
      pid: main,
      processIdentity: mainState.processIdentity,
      memory,
      descriptors,
      fs: {} as unknown as FileSystem,
      service: mainClient,
      signals: mainState.signals,
      wake: new Int32Array(new SharedArrayBuffer(4)),
    });

    // Trigger default fatal action on main (restore DEFAULT or unblock SIGTERM).
    let thrown: unknown;
    try {
      if (mode === "restore-default") {
        abi.imports.signal!(SIGTERM, SignalDisposition.DEFAULT);
      } else {
        new DataView(memory.buffer).setBigUint64(64, 1n << BigInt(SIGTERM - 1), true);
        abi.imports.signal_mask!(SignalMaskHow.UNBLOCK, 64, 0);
      }
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProcessSignalExit);
    expect((thrown as ProcessSignalExit).signal).toBe(SIGTERM);
    expect(readOutcome(mainState.signals.outcome)).toMatchObject({
      kind: "signaled",
      code: SIGTERM,
    });
    expect(readOutcome(threadState.signals.outcome)).toMatchObject({
      kind: "signaled",
      code: SIGTERM,
    });
    expect(revokedPids).toContain(main);
    expect(revokedPids).toContain(thread);
    expect(exitTargets).toEqual([[main]]);
  };

  await runPendingDefaultCase("restore-default");
  await runPendingDefaultCase("unblock");

  // Handled/ignored group SIGTERM without taking default must leave the sibling thread alive.
  const keptMain = await tree.spawn(root, { pgroup: 0 });
  const keptThread = await tree.spawn(keptMain, { processKind: "thread", job: -1 });
  const keptMainState = workerProcessState(tree.transport(keptMain));
  const keptThreadState = workerProcessState(tree.transport(keptThread));
  setSignalDisposition(keptMainState.signals.signalState, SIGTERM, SignalDisposition.IGNORE);
  expect(await tree.client(root).killGroupAsync(root, keptMain, SIGTERM)).toBe(0);
  expect(readOutcome(keptMainState.signals.outcome)).toBeNull();
  expect(readOutcome(keptThreadState.signals.outcome)).toBeNull();

  // Supervisor host teardown also retires an independent-job sibling thread (revocation + handle stop)
  // when main exits by signal.
  const terminated: number[] = [];
  const registry = new ExecutableRegistry();
  const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  registry.register("/bin/worker", { module: emptyModule, adapter: "test" });
  const supervisor = new ProcessSupervisor({
    registry,
    launch: (context) => ({
      terminate: () => {
        terminated.push(context.pid);
      },
    }),
  });
  cleanup.push(() => supervisor.dispose());
  const supRoot = supervisor.createRoot();
  const supMain = supervisor.spawn(supRoot, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  await supervisor.start(supMain);
  const supThread = supervisor.spawn(supMain, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    processKind: "thread",
    fds: [],
  });
  await supervisor.start(supThread);
  let threadRevoked = false;
  supervisor.registerRevocation(supThread, () => {
    threadRevoked = true;
  });
  const threadExits: { readonly pid: number; readonly result: unknown }[] = [];
  const offThreadExit = supervisor.onChildExit((event) => {
    if (event.pid === supThread) threadExits.push(event);
  });
  cleanup.push(offThreadExit);
  supervisor.defaultSignal(supMain, SIGTERM);
  expect(threadRevoked).toBe(true);
  expect(supervisor.get(supMain)?.result).toMatchObject({ kind: "signaled", code: SIGTERM });
  expect(threadExits).toMatchObject([
    { pid: supThread, result: { kind: "signaled", code: SIGTERM } },
  ]);
  expect(terminated).toContain(supMain);
  expect(terminated).toContain(supThread);
});

test("catchable group signal falls back to a running sibling if the primary exits normally after selection", async () => {
  const tree = createProcessTree();
  const root = tree.root.pid;
  const main = await tree.spawn(root, { pgroup: 0 });
  const thread = await tree.spawn(main, { processKind: "thread", job: -1 });
  const mainState = workerProcessState(tree.transport(main));
  const threadState = workerProcessState(tree.transport(thread));
  setSignalDisposition(threadState.signals.signalState, SIGTERM, SignalDisposition.HANDLE);

  // Snapshot logical target while main is still live, then settle main with an ordinary exit.
  const targets = [{ primary: mainState, members: [mainState, threadState] }];
  claimOutcome(mainState.signals.outcome, { kind: "exited", code: 0 });
  const ownerRoot = Reflect.get(tree.harness.service!, "roots").get(1);
  const delivered = deliverOwnerGroupTargets(ownerRoot, targets, SIGTERM, []);
  expect(delivered.delivered).toBe(true);
  expect(readOutcome(mainState.signals.outcome)).toMatchObject({ kind: "exited", code: 0 });
  expect(controlLoad(threadState.signals.signalState, SIGTERM) & SIGNAL_PENDING).toBe(
    SIGNAL_PENDING,
  );
  expect(delivered.pids).toContain(thread);

  // When primary IS still live and accepts delivery, sibling must NOT receive a duplicate signal.
  const main2 = await tree.spawn(root, { pgroup: 0 });
  const thread2 = await tree.spawn(main2, { processKind: "thread", job: -1 });
  const main2State = workerProcessState(tree.transport(main2));
  const thread2State = workerProcessState(tree.transport(thread2));
  setSignalDisposition(main2State.signals.signalState, SIGTERM, SignalDisposition.HANDLE);
  setSignalDisposition(thread2State.signals.signalState, SIGTERM, SignalDisposition.HANDLE);
  const delivered2 = deliverOwnerGroupTargets(
    ownerRoot,
    [{ primary: main2State, members: [main2State, thread2State] }],
    SIGTERM,
    [],
  );
  expect(delivered2.delivered).toBe(true);
  expect(controlLoad(main2State.signals.signalState, SIGTERM) & SIGNAL_PENDING).toBe(
    SIGNAL_PENDING,
  );
  expect(controlLoad(thread2State.signals.signalState, SIGTERM) & SIGNAL_PENDING).toBe(0);
});

test("supervisor thread fatal default retires siblings when leader exit awaits acknowledgement and spares them while leader is live", async () => {
  const terminated: number[] = [];
  const registry = new ExecutableRegistry();
  const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  registry.register("/bin/worker", { module: emptyModule, adapter: "test" });
  let heldLeader = -1;
  let allowLeaderExit = false;
  const supervisor = new ProcessSupervisor({
    registry,
    canConfirmExit: (pid) => pid !== heldLeader || allowLeaderExit,
    launch: (context) => ({
      terminate: () => {
        terminated.push(context.pid);
      },
    }),
  });
  cleanup.push(() => supervisor.dispose());
  const supRoot = supervisor.createRoot();

  // Case 1: leader published ordinary exit 0, but its output-drain acknowledgement is held.
  const main = supervisor.spawn(supRoot, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  heldLeader = main;
  await supervisor.start(main);
  const threadA = supervisor.spawn(main, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    processKind: "thread",
    fds: [],
  });
  const threadB = supervisor.spawn(main, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    processKind: "thread",
    fds: [],
  });
  await supervisor.start(threadA);
  await supervisor.start(threadB);
  let threadBRevoked = false;
  supervisor.registerRevocation(threadB, () => {
    threadBRevoked = true;
  });
  const threadBExits: { readonly pid: number; readonly result: unknown }[] = [];
  const offExit = supervisor.onChildExit((event) => {
    if (event.pid === threadB) threadBExits.push(event);
  });
  cleanup.push(offExit);

  supervisor.exit(main, 0);
  expect(supervisor.get(main)?.result).toBeNull();
  expect(readOutcome(supervisor.get(main)!.outcome)).toMatchObject({ kind: "exited", code: 0 });

  supervisor.defaultSignal(threadA, SIGTERM);
  expect(threadBRevoked).toBe(true);
  expect(threadBExits).toMatchObject([
    { pid: threadB, result: { kind: "signaled", code: SIGTERM } },
  ]);
  expect(terminated).toContain(threadA);
  expect(terminated).toContain(threadB);
  expect(supervisor.get(main)?.result).toBeNull();
  expect(readOutcome(supervisor.get(main)!.outcome)).toMatchObject({ kind: "exited", code: 0 });

  allowLeaderExit = true;
  supervisor.exit(main, 0);
  expect(supervisor.get(main)?.result).toMatchObject({ kind: "exited", code: 0 });

  // Case 2: genuinely live leader negative control — thread fatal default spares leader and peer.
  const liveMain = supervisor.spawn(supRoot, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  await supervisor.start(liveMain);
  const liveThreadA = supervisor.spawn(liveMain, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    processKind: "thread",
    fds: [],
  });
  const liveThreadB = supervisor.spawn(liveMain, {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    processKind: "thread",
    fds: [],
  });
  await supervisor.start(liveThreadA);
  await supervisor.start(liveThreadB);
  let liveThreadBRevoked = false;
  supervisor.registerRevocation(liveThreadB, () => {
    liveThreadBRevoked = true;
  });

  supervisor.defaultSignal(liveThreadA, SIGTERM);
  expect(liveThreadBRevoked).toBe(false);
  expect(readOutcome(supervisor.get(liveMain)!.outcome)).toBeNull();
  expect(readOutcome(supervisor.get(liveThreadB)!.outcome)).toBeNull();
  expect(terminated).toContain(liveThreadA);
  expect(terminated).not.toContain(liveMain);
  expect(terminated).not.toContain(liveThreadB);
});

function workerSpawnSpec(processKind?: "process" | "thread"): SpawnRequest {
  return {
    executable: "/bin/worker",
    argv: ["/bin/worker"],
    env: {},
    cwd: "/",
    job: -1,
    ...(processKind ? { processKind } : {}),
    fds: [],
  };
}

test("row-local thread kill does not poison later thread starts after leader exits normally, while no-leader fatal retirement does", async () => {
  const launched: number[] = [];
  const registry = new ExecutableRegistry();
  const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  registry.register("/bin/worker", { module: emptyModule, adapter: "test" });
  const supervisor = new ProcessSupervisor({
    registry,
    launch: (context) => {
      launched.push(context.pid);
      return { terminate() {} };
    },
  });
  cleanup.push(() => supervisor.dispose());
  const supRoot = supervisor.createRoot();

  const main = supervisor.spawn(supRoot, workerSpawnSpec());
  await supervisor.start(main);
  const threadA = supervisor.spawn(main, workerSpawnSpec("thread"));
  const threadB = supervisor.spawn(main, workerSpawnSpec("thread"));
  await supervisor.start(threadA);
  await supervisor.start(threadB);

  // Row-local kill of threadA while main is live must NOT record a logical-process fatal signal.
  supervisor.kill(threadA, SIGKILL);
  expect(readOutcome(supervisor.get(main)!.outcome)).toBeNull();

  // Main then exits normally; threadB spawning threadC must launch normally.
  supervisor.exit(main, 0);
  const threadC = supervisor.spawn(threadB, workerSpawnSpec("thread"));
  await supervisor.start(threadC);
  expect(launched).toContain(threadC);
  expect(readOutcome(supervisor.get(threadC)!.outcome)).toBeNull();

  // When threadB takes fatal SIGTERM with no live leader, a pre-reserved threadD must NOT launch
  // and receives the exact SIGTERM outcome.
  const threadD = supervisor.reserveSpawn(threadC, workerSpawnSpec("thread"));
  const threadDExits: { readonly pid: number; readonly result: unknown }[] = [];
  const offExit = supervisor.onChildExit((event) => {
    if (event.pid === threadD) threadDExits.push(event);
  });
  cleanup.push(offExit);
  supervisor.defaultSignal(threadB, SIGTERM);
  await supervisor.start(threadD);
  expect(launched).not.toContain(threadD);
  expect(threadDExits).toMatchObject([
    { pid: threadD, result: { kind: "signaled", code: SIGTERM } },
  ]);

  // Reaping the final retired record of a fatally-terminated leader prunes its fatal entry
  // immediately without waiting for another reservation or supervisor disposal.
  const doomed = supervisor.spawn(supRoot, workerSpawnSpec());
  await supervisor.start(doomed);
  const doomedJob = supervisor.jobOf(doomed);
  supervisor.kill(doomed, SIGKILL);
  while (!supervisor.jobRetired(doomedJob)) await Bun.sleep(1);
  const retirement: { fatalLogicalSignal(pid: number): number | undefined } = Reflect.get(
    supervisor,
    "retirement",
  );
  expect(retirement.fatalLogicalSignal(doomed)).toBe(SIGKILL);
  expect(supervisor.wait(supRoot, doomed)).toMatchObject({ kind: "signaled", code: SIGKILL });
  expect(retirement.fatalLogicalSignal(doomed)).toBeUndefined();
});

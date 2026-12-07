import { afterEach, describe, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { createNullDevice } from "../core/devices.js";
import { controlLoad, controlStore } from "../proc/control.js";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directorySlots,
  returnDirectoryProcess,
} from "../proc/directory.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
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
import { SIGNAL_PENDING, SignalDisposition, setSignalDisposition } from "../proc/signals.js";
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
    const exitedVfsPids: number[] = [];
    const kernel: FakeKernel = {
      async spawnFds(_parentPid, _childPid, fds) {
        parked.resolve();
        await release.promise;
        return Array.from(fds);
      },
      async exitProcess(pid) {
        exitedVfsPids.push(pid);
      },
    };
    const tree = createProcessTree({ kernel });
    const root = tree.root.pid;
    const leader = await tree.spawn(root, { pgroup: 0 });
    const sibling = await tree.spawn(root);
    const fd = tree.openVfsFd(sibling);
    const leaderTransport = tree.transport(leader);
    const slotsBefore = directorySlots(tree.root.directory).length;

    // Start spawning a child into `leader`'s group; it passes Turn P and parks in SPAWN_FDS.
    const pendingSpawn = tree
      .client(sibling)
      .spawnAsync(sibling, spawnBody({ pgroup: leader, fds: [{ parent: fd, child: 3 }] }));
    await parked.promise;

    // While parked, finish and reap `leader`, emptying its process group.
    claimOutcome(workerProcessState(leaderTransport).signals.outcome, { kind: "exited", code: 0 });
    returnDirectoryProcess(leaderTransport);
    confirmDirectoryProcess(leaderTransport);
    collectDirectoryProcess(leaderTransport);
    expect(await tree.client(root).setpgidAsync(root, 0, leader)).toBe(-ProcessErrno.PERM);
    expect(await tree.client(root).killGroupAsync(root, leader, 0)).toBe(-ProcessErrno.SRCH);

    // Release SPAWN_FDS: Turn C re-validates, fails EPERM, and rolls back the child's kernel process.
    release.resolve();
    expect(await errnoAsync(() => pendingSpawn)).toBe(ProcessErrno.PERM);
    await tree.harness.settle();
    expect(exitedVfsPids.length).toBe(1);
    expect(directorySlots(tree.root.directory).length).toBe(slotsBefore - 1);
  });

  test("inherited spawn picks up parent's new group when parent moves during SPAWN_FDS", async () => {
    const parked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const kernel: FakeKernel = {
      async spawnFds(_parentPid, _childPid, fds) {
        parked.resolve();
        await release.promise;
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

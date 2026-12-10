import { expect, spyOn, test } from "bun:test";
import { TaggedCells, controlCas, controlLoad } from "../proc/control.js";
import {
  collectDirectoryJob,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryCapacity,
  directoryJob,
  directoryJobs,
  directorySlots,
  findDirectoryJob,
  findDirectoryProcess,
  reserveDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../proc/directory.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { ProcessErrno, ProcessError, type ProcessExit } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { DescriptorTable } from "../core/descriptors.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { TtyController } from "../proc/tty/controller.js";
import { createLogicalStopStore } from "../proc/owner/stop.js";
import { allocateTtyTable } from "../proc/tty/table.js";
import { allocateOwnerRequestArea, OwnerLaneView } from "../proc/owner/lane.js";
import { OwnerPipeDirectory } from "../proc/owner/pipe-directory.js";
import { serveSpawn, type OwnerImage } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";

/** Pause a reservation synchronously at the first load of the marker cell. `live` matches
 * only validity-checked views, which skip the job lookup's help scan. `after` resumes the
 * race once the load has returned its value instead of before the load runs. */
function pauseAtLoad(
  marker: TaggedCells,
  race: () => void,
  reserve: () => void,
  { live = false, after = false } = {},
): void {
  const load = TaggedCells.prototype.load;
  let armed = true;
  TaggedCells.prototype.load = function (this: TaggedCells, index?: number): number {
    const hit =
      armed &&
      this.buffer === marker.buffer &&
      this.byteOffset === marker.byteOffset &&
      (!live || this.validity !== undefined);
    if (hit) armed = false;
    if (hit && !after) race();
    const value = load.call(this, index);
    if (hit && after) race();
    return value;
  };
  try {
    reserve();
  } finally {
    TaggedCells.prototype.load = load;
  }
  expect(armed).toBe(false);
}

/**
 * A pause the process owner arms just before its commit turn: the first matching load after
 * that runs inside the commit, which does its checks and its allocation in one turn.
 */
function commitPause(
  marker: TaggedCells,
  race: () => void,
  { live = false, after = false } = {},
): { arm(): void; restore(): void } {
  const load = TaggedCells.prototype.load;
  let armed = false;
  let hit = false;
  TaggedCells.prototype.load = function (this: TaggedCells, index?: number): number {
    const matches =
      armed &&
      this.buffer === marker.buffer &&
      this.byteOffset === marker.byteOffset &&
      (!live || this.validity !== undefined);
    if (matches) [armed, hit] = [false, true];
    if (matches && !after) race();
    const value = load.call(this, index);
    if (matches && after) race();
    return value;
  };
  return {
    arm: () => {
      armed = true;
    },
    restore: () => {
      TaggedCells.prototype.load = load;
      expect(hit).toBe(true);
    },
  };
}

/** Row allocation scans every published job's pending count before it claims a process row.
 * Loading the marker job's count therefore pauses a reservation inside its allocation step. */
function duringAllocation(marker: TaggedCells, race: () => void, reserve: () => void): void {
  pauseAtLoad(marker, race, reserve);
}

function processClient(
  transport: WorkerProcessTransport,
  descriptors: DescriptorTable,
  posted: unknown[] = [],
) {
  return new WorkerProcessClient({
    transport,
    descriptors,
    codec: createWorkerPipeCodec(),
    postMessage(message) {
      posted.push(message);
    },
  });
}

/** `caller`'s image as the process owner registered it, drawing ids past every fixture row. */
function ownerImage(caller: WorkerProcessTransport): OwnerImage {
  const identities = new ProcessIdentityAllocator(caller.identity);
  identities.observePid(1000);
  const pipes = new PipePublicationRegistry();
  const ttyTable = allocateTtyTable();
  const ttys = new TtyController(ttyTable, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => false,
    isSigttouIgnoredOrBlocked: () => false,
  });
  return {
    key: 1,
    holder: 1,
    root: {
      key: 1,
      directory: caller.directory,
      identity: caller.identity,
      identities,
      pipes,
      pipeRegistry: pipes.handle(),
      pipeDirectory: new OwnerPipeDirectory(),
      ttyTable,
      ttys,
      jobControl: createLogicalStopStore(),
      spawnStartReceipts: new Map(),
      vfsAllocator: new SharedArrayBuffer(8),
    },
    handle: { directory: caller.directory, slot: caller.slot, pid: caller.pid },
    generation: caller.generation,
    contextKey: 1,
    caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
    lane: new OwnerLaneView(allocateOwnerRequestArea()),
    retired: false,
  };
}

function thrown(attempt: () => unknown): ProcessError {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError);
    return error as ProcessError;
  }
  throw new Error("the attempt did not throw");
}

/**
 * Spawn through the process owner's two turns and require a refusal that publishes nothing.
 * `pause` is armed just before the commit turn. Resolves to the refusal's errno.
 */
async function refusedOwnerSpawn(
  caller: WorkerProcessTransport,
  job: number,
  pause?: ReturnType<typeof commitPause>,
): Promise<number> {
  const request = {
    executable: "next",
    argv: [],
    env: {},
    cwd: "/",
    job,
    fds: [],
    bindings: [],
    resources: [],
    cells: [],
  };
  try {
    const result = await serveSpawn(
      ownerImage(caller),
      request,
      {
        launch() {
          throw new Error("a refused spawn launched its child");
        },
        report(error) {
          throw error;
        },
        barrier: (step) => {
          if (step === "cloned") pause?.arm();
        },
      },
      { id: 1 },
    );
    expect(result).toBeLessThan(0);
    return -result;
  } finally {
    pause?.restore();
  }
}

function expectFullDirectory(root: WorkerProcessTransport): void {
  expect(directorySlots(root.directory)).toHaveLength(directoryCapacity(root.directory));
}

function confirmExit(member: WorkerProcessTransport): void {
  claimOutcome(workerProcessState(member).signals.outcome, { kind: "exited", code: 0 });
  confirmDirectoryProcess(member);
}

test("a spawn that fails allocation never makes its job look occupied to a nonblocking job wait", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  const leaderState = workerProcessState(leader);
  const descriptors = new DescriptorTable();
  const client = processClient(root, descriptors);
  let waited: ProcessExit | null | undefined;
  try {
    expect(directorySlots(root.directory)).toHaveLength(3);
    duringAllocation(
      workerProcessState(bystander).jobPending,
      () => {
        // The job's last real member exits and is confirmed while the spawn is paused.
        claimOutcome(leaderState.signals.outcome, { kind: "exited", code: 0 });
        confirmDirectoryProcess(leader);
        waited = client.waitJob(root.pid, 2);
      },
      () => {
        const error = thrown(() =>
          reserveDirectoryProcess(leader, 4, leader.pid, 2, root.pid, leaderState.jobSlot),
        );
        // The paused scan proves the attempt reached allocation. The job became terminal
        // there, so its refusal outranks the full directory.
        expect(error.errno).toBe(ProcessErrno.CHILD);
        expect(error.message).toBe("unknown or collected job");
      },
    );
    // A null result is EAGAIN: the wait counted a child that never existed.
    expect(waited).toMatchObject({ kind: "exited", code: 0 });
    expect(findDirectoryProcess(root, 4)).toBeUndefined();
  } finally {
    descriptors.dispose();
  }
});

test("a caller-fatal job that closes while the spawn allocates is refused at the join", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const owner = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leader = {
    ...root,
    ...reserveDirectoryProcess(owner, 3, owner.pid, 3, owner.pid, undefined, true, "caller-fatal"),
  };
  const leaderState = workerProcessState(leader);
  // The root joins. A member caller would report its own exit instead, once an earlier sweep
  // had already signaled it; the next test covers the join running the first closing sweep.
  duringAllocation(
    workerProcessState(owner).jobPending,
    () => claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 }),
    () =>
      expect(() =>
        reserveDirectoryProcess(root, 4, root.pid, 3, owner.pid, leaderState.jobSlot),
      ).toThrow("owned job is closing"),
  );
  expect(controlLoad(leaderState.jobPending)).toBe(1);
  expect(findDirectoryProcess(root, 4)).toBeUndefined();
  // The refused row was released, so the last slot is free for an unrelated spawn.
  expect(reserveDirectoryProcess(root, 5, root.pid, 5, root.pid).pid).toBe(5);
});

test("a member caller killed by the join's own closing sweep still reports the closing job", async () => {
  const root = createWorkerProcessTransport({ capacity: 5 });
  // Allocator-assigned ids keep the attempted child's pid distinct from every fixture row.
  const ids = new ProcessIdentityAllocator(root.identity);
  const [ownerPid, leaderPid, bystanderPid] = [ids.pid(), ids.pid(), ids.pid()];
  const owner = {
    ...root,
    ...reserveDirectoryProcess(root, ownerPid, root.pid, ids.job(), root.pid),
  };
  const leaderJob = ids.job();
  const leader = {
    ...root,
    ...reserveDirectoryProcess(
      owner,
      leaderPid,
      owner.pid,
      leaderJob,
      owner.pid,
      undefined,
      true,
      "caller-fatal",
    ),
  };
  const bystander = {
    ...root,
    ...reserveDirectoryProcess(root, bystanderPid, root.pid, ids.job(), root.pid),
  };
  const errno = await refusedOwnerSpawn(
    leader,
    leaderJob,
    commitPause(
      workerProcessState(bystander).jobPending,
      // The owner's SIGKILL is published, but no sweep has closed its job yet.
      () => claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 }),
    ),
  );
  expect(errno).toBe(ProcessErrno.CHILD);
  expect(
    controlLoad(directoryJob(root.directory, workerProcessState(leader).jobSlot).lifetime),
  ).toBe(3);
  // The join's sweep killed the caller only after the join had sampled it alive.
  expect(readOutcome(workerProcessState(leader).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
});

test("a full directory does not mask a completed job's refusal as retryable", async () => {
  const root = createWorkerProcessTransport({ capacity: 2 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  // The job's only member is confirmed but unreaped, so the job is empty and both rows are full.
  confirmExit(leader);
  expectFullDirectory(root);
  expect(await refusedOwnerSpawn(root, 2)).toBe(ProcessErrno.CHILD);
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(0);
});

test("a full directory does not mask a closing caller-fatal job's refusal as retryable", async () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const owner = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leader = {
    ...root,
    ...reserveDirectoryProcess(owner, 3, owner.pid, 3, owner.pid, undefined, true, "caller-fatal"),
  };
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 });
  settleDirectoryJobLifetimes(root.directory);
  expectFullDirectory(root);
  expect(await refusedOwnerSpawn(root, 3)).toBe(ProcessErrno.CHILD);
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(1);
});

test("a full directory does not mask a job that completes after the first admission check", async () => {
  const root = createWorkerProcessTransport({ capacity: 2 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  expectFullDirectory(root);
  const errno = await refusedOwnerSpawn(
    root,
    2,
    // The commit's admission check has just read pending == 1 when the last member is confirmed.
    commitPause(workerProcessState(leader).jobPending, () => confirmExit(leader), {
      live: true,
      after: true,
    }),
  );
  expect(errno).toBe(ProcessErrno.CHILD);
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(0);
});

test("a known job collected while the spawn allocates is reported as a collected job", async () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  expect(directorySlots(root.directory)).toHaveLength(3);
  const descriptors = new DescriptorTable();
  let waited: ProcessExit | null | undefined;
  try {
    const owner = processClient(root, descriptors);
    const errno = await refusedOwnerSpawn(
      root,
      2,
      commitPause(workerProcessState(bystander).jobPending, () => {
        // The wait wins: the job's last member is confirmed and its owner collects the job.
        confirmExit(leader);
        waited = owner.waitJob(root.pid, 2);
      }),
    );
    expect(waited).toMatchObject({ kind: "exited", code: 0 });
    expect(errno).toBe(ProcessErrno.CHILD);
  } finally {
    descriptors.dispose();
  }
});

test("a caller that dies before its target job is collected reports its own exit", async () => {
  const root = createWorkerProcessTransport({ capacity: 5 });
  const caller = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const target = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 4, root.pid, 4, root.pid) };
  const descriptors = new DescriptorTable();
  let waited: ProcessExit | null | undefined;
  try {
    const owner = processClient(root, descriptors);
    const errno = await refusedOwnerSpawn(
      caller,
      3,
      commitPause(workerProcessState(bystander).jobPending, () => {
        // The caller is killed first. Only then is the target job emptied and collected.
        claimOutcome(workerProcessState(caller).signals.outcome, { kind: "signaled", code: 9 });
        confirmExit(target);
        waited = owner.waitJob(root.pid, 3);
      }),
    );
    expect(waited).toMatchObject({ kind: "exited", code: 0 });
    expect(errno).toBe(ProcessErrno.SRCH);
  } finally {
    descriptors.dispose();
  }
});

/** A caller-fatal job whose owner the root can kill, confirm and collect mid-sweep. */
function unrelatedCallerFatalJob(root: WorkerProcessTransport, pid: number) {
  const owner = { ...root, ...reserveDirectoryProcess(root, pid, root.pid, pid, root.pid) };
  const member = {
    ...root,
    ...reserveDirectoryProcess(owner, pid + 1, pid, pid + 1, pid, undefined, true, "caller-fatal"),
  };
  const memberState = workerProcessState(member);
  return {
    owner,
    memberPending: memberState.jobPending,
    memberOutcome: memberState.signals.outcome,
    lifetime: directoryJob(root.directory, memberState.jobSlot).lifetime,
    /** Another worker's sweep settles the job to closing, then the root consumes its owner. */
    collectOwner(client: WorkerProcessClient) {
      claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 });
      confirmDirectoryProcess(owner);
      expect(client.wait(root.pid, pid)).toMatchObject({ kind: "signaled" });
    },
  };
}

test("a lifetime sweep tolerates another sweep settling a job and collecting its owner", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const unrelated = unrelatedCallerFatalJob(root, 2);
  const descriptors = new DescriptorTable();
  try {
    const client = processClient(root, descriptors);
    // The paused sweep has sampled lifetime 1 when the owner is settled and collected.
    pauseAtLoad(
      unrelated.lifetime,
      () => unrelated.collectOwner(client),
      () => settleDirectoryJobLifetimes(root.directory),
      { after: true },
    );
    expect(controlLoad(unrelated.lifetime)).toBe(3);
  } finally {
    descriptors.dispose();
  }
});

test("a full directory keeps EAGAIN without sweeping an unrelated closing job", async () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const target = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const unrelated = unrelatedCallerFatalJob(root, 3);
  expectFullDirectory(root);
  const errno = await refusedOwnerSpawn(
    root,
    2,
    commitPause(
      unrelated.memberPending,
      // After the commit's admission sweep, the unrelated owner's SIGKILL is published unsettled.
      () =>
        claimOutcome(workerProcessState(unrelated.owner).signals.outcome, {
          kind: "signaled",
          code: 9,
        }),
    ),
  );
  expect(errno).toBe(ProcessErrno.AGAIN);
  expect(controlLoad(workerProcessState(target).jobPending)).toBe(1);
  // The capacity recheck read only its target, so the unrelated job closes on its next sweep.
  expect(controlLoad(unrelated.lifetime)).toBe(1);
  expect(readOutcome(unrelated.memberOutcome)).toBeNull();
  settleDirectoryJobLifetimes(root.directory);
  expect(controlLoad(unrelated.lifetime)).toBe(3);
  expect(readOutcome(unrelated.memberOutcome)).toMatchObject({ kind: "signaled", code: 9 });
});

/** A caller-fatal job owned by `owner`, with one member that leads it. */
function callerFatalJob(owner: WorkerProcessTransport, ids: ProcessIdentityAllocator) {
  const job = ids.job();
  const member = {
    ...owner,
    ...reserveDirectoryProcess(
      owner,
      ids.pid(),
      owner.pid,
      job,
      owner.pid,
      undefined,
      true,
      "caller-fatal",
    ),
  };
  const state = workerProcessState(member);
  return { member, job, lifetime: directoryJob(owner.directory, state.jobSlot).lifetime };
}

test("a spawn finishes a competing sweep paused at lifetime 3 before it admits a member's child", async () => {
  const root = createWorkerProcessTransport({ capacity: 6 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const owner = {
    ...root,
    ...reserveDirectoryProcess(root, ids.pid(), root.pid, ids.job(), root.pid),
  };
  const closing = callerFatalJob(owner, ids);
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 });
  // Another worker's sweep closed the job and paused before it signalled the members.
  expect(controlCas(closing.lifetime, 0, 1, 3)).toBe(1);
  const before = directorySlots(root.directory).length;
  expect(await refusedOwnerSpawn(closing.member, -1)).toBe(ProcessErrno.SRCH);
  expect(readOutcome(workerProcessState(closing.member).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
  expect(directorySlots(root.directory)).toHaveLength(before);
});

test("a spawn cascades a paused closure into the caller-fatal jobs its members own", async () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const owner = {
    ...root,
    ...reserveDirectoryProcess(root, ids.pid(), root.pid, ids.job(), root.pid),
  };
  const outer = callerFatalJob(owner, ids);
  // The outer job's member owns a caller-fatal job of its own.
  const inner = callerFatalJob(outer.member, ids);
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 });
  expect(controlCas(outer.lifetime, 0, 1, 3)).toBe(1);
  const before = directorySlots(root.directory).length;
  expect(await refusedOwnerSpawn(inner.member, -1)).toBe(ProcessErrno.SRCH);
  expect(controlLoad(inner.lifetime)).toBe(3);
  for (const member of [outer.member, inner.member])
    expect(readOutcome(workerProcessState(member).signals.outcome)).toMatchObject({
      kind: "signaled",
      code: 9,
    });
  expect(directorySlots(root.directory)).toHaveLength(before);
});

test("directory scans reach the highest claimed slot after the slots below it are freed", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const member = () => {
    const job = ids.job();
    const process = {
      ...root,
      ...reserveDirectoryProcess(root, ids.pid(), root.pid, job, root.pid),
    };
    return { process, job, slot: workerProcessState(process).jobSlot };
  };
  const freed = [member(), member()];
  const highest = member();
  for (const { process, job, slot } of freed) {
    confirmExit(process);
    collectDirectoryJob(root.directory, slot, job);
  }
  expect(directoryJobs(root.directory)).toEqual([0, highest.slot]);
  expect(findDirectoryJob(root.directory, highest.job)?.slot).toBe(highest.slot);
  expect(findDirectoryProcess(root, highest.process.pid)?.pid).toBe(highest.process.pid);
  // A new job refills the lowest free slot; the highest one stays in every scan.
  const refill = member();
  expect(refill.slot).toBeLessThan(highest.slot);
  expect(directoryJobs(root.directory)).toEqual([0, refill.slot, highest.slot]);
});

/** Create a confirmed child whose parent has already exited, waiting for the next `retireOrphans` pass. */
function makeConfirmedOrphan(
  root: WorkerProcessTransport,
  parentPid: number,
  orphanPid: number,
): WorkerProcessTransport {
  const orphanParent = {
    ...root,
    ...reserveDirectoryProcess(root, parentPid, root.pid, parentPid, root.pid),
  };
  const orphan = {
    ...root,
    ...reserveDirectoryProcess(orphanParent, orphanPid, orphanParent.pid, orphanPid, root.pid),
  };
  // Confirm the child while its parent is still running so it stays live until parent exits.
  confirmExit(orphan);
  expect(findDirectoryProcess(root, orphan.pid)?.pid).toBe(orphan.pid);
  // Claim the parent's exit outcome without confirming it so `orphan` is now an uncollected orphan.
  claimOutcome(workerProcessState(orphanParent).signals.outcome, { kind: "exited", code: 0 });
  expect(findDirectoryProcess(root, orphan.pid)?.pid).toBe(orphan.pid);
  return orphan;
}

function peekLowWord(cells: TaggedCells): number {
  return Number(cells.peek(0) & 0xffffffffn);
}

test("concurrent collection at confirmDirectoryProcess collectibility transition never leaks job pending or skips cleanup", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leaderState = workerProcessState(leader);
  const child = {
    ...root,
    ...reserveDirectoryProcess(leader, 3, leader.pid, 2, root.pid, leaderState.jobSlot),
  };
  const childState = workerProcessState(child);
  const orphan = makeConfirmedOrphan(root, 4, 5);
  claimOutcome(childState.signals.outcome, { kind: "exited", code: 0 });
  expect(controlLoad(directoryJob(root.directory, leaderState.jobSlot, 2).pending)).toBe(2);

  const confirmedOffset = childState.confirmed.byteOffset;
  const jobConfirmedOffset = childState.jobConfirmed.byteOffset;
  const wakeBefore = Atomics.load(childState.wake, 0);
  let inProbe = false;
  let postCasCheckHits = 0;
  let sawJobConfirmedFirst = false;
  let collected = false;
  let wakeAfterCollect = wakeBefore;

  const isTargetCell = (cell: TaggedCells): boolean =>
    cell.buffer === root.directory &&
    (cell.byteOffset === confirmedOffset || cell.byteOffset === jobConfirmedOffset);

  const probeCollectibility = (): void => {
    if (inProbe) return;
    const confirmedNow = peekLowWord(childState.confirmed);
    const jobConfirmedNow = peekLowWord(childState.jobConfirmed);
    inProbe = true;
    try {
      if (jobConfirmedNow === 1 && confirmedNow === 0) {
        sawJobConfirmedFirst = true;
        expect(thrown(() => collectDirectoryProcess(child)).errno).toBe(ProcessErrno.AGAIN);
        return;
      }
      if (confirmedNow !== 1 || jobConfirmedNow !== 1 || collected) return;
      collected = true;
      expect(collectDirectoryProcess(child)).toMatchObject({ kind: "exited", code: 0 });
      wakeAfterCollect = Atomics.load(childState.wake, 0);
    } finally {
      inProbe = false;
    }
  };

  const origCheck = TaggedCells.prototype.check;
  const origCas = TaggedCells.prototype.compareExchange;
  const origCasCommitted = TaggedCells.prototype.compareExchangeCommitted;
  const checkSpy = spyOn(TaggedCells.prototype, "check").mockImplementation(function (
    this: TaggedCells,
  ) {
    if (
      !inProbe &&
      isTargetCell(this) &&
      peekLowWord(childState.confirmed) === 1 &&
      peekLowWord(childState.jobConfirmed) === 1
    ) {
      postCasCheckHits++;
      probeCollectibility();
    }
    return origCheck.call(this);
  });
  const casSpy = spyOn(TaggedCells.prototype, "compareExchange").mockImplementation(function (
    this: TaggedCells,
    index: number,
    expected: number,
    replacement: number,
  ) {
    const previous = origCas.call(this, index, expected, replacement);
    if (isTargetCell(this) && replacement === 1) probeCollectibility();
    return previous;
  });
  const casCommittedSpy = spyOn(
    TaggedCells.prototype,
    "compareExchangeCommitted",
  ).mockImplementation(function (
    this: TaggedCells,
    index: number,
    expected: number,
    replacement: number,
  ) {
    const won = origCasCommitted.call(this, index, expected, replacement);
    if (won && isTargetCell(this) && replacement === 1) probeCollectibility();
    return won;
  });

  try {
    confirmDirectoryProcess(child);
  } finally {
    casCommittedSpy.mockRestore();
    casSpy.mockRestore();
    checkSpy.mockRestore();
  }

  expect(postCasCheckHits).toBe(0);
  expect(sawJobConfirmedFirst).toBe(true);
  expect(collected).toBe(true);
  expect(findDirectoryProcess(root, child.pid)).toBeUndefined();
  expect(controlLoad(directoryJob(root.directory, leaderState.jobSlot, 2).pending)).toBe(1);
  expect(findDirectoryProcess(root, orphan.pid)).toBeUndefined();
  expect(Atomics.load(childState.wake, 0)).toBeGreaterThan(wakeAfterCollect);
  expect(Atomics.load(childState.wake, 0)).toBeGreaterThan(wakeBefore);
});

test("concurrent job collection after last pending decrement still runs orphan retirement and wake", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leaderState = workerProcessState(leader);
  const orphan = makeConfirmedOrphan(root, 4, 5);
  claimOutcome(leaderState.signals.outcome, { kind: "exited", code: 0 });
  expect(controlLoad(directoryJob(root.directory, leaderState.jobSlot, 2).pending)).toBe(1);

  const pendingOffset = leaderState.jobPending.byteOffset;
  let inCollect = false;
  let jobCollected = false;
  let wakeAfterJobCollect = Atomics.load(leaderState.wake, 0);

  const origCheck = TaggedCells.prototype.check;
  const checkSpy = spyOn(TaggedCells.prototype, "check").mockImplementation(function (
    this: TaggedCells,
  ) {
    const shouldCollect =
      !inCollect &&
      !jobCollected &&
      this.buffer === root.directory &&
      this.byteOffset === pendingOffset &&
      peekLowWord(leaderState.jobPending) === 0;
    if (!shouldCollect) return origCheck.call(this);
    jobCollected = true;
    inCollect = true;
    try {
      expect(collectDirectoryJob(root.directory, leaderState.jobSlot, 2)).toMatchObject({
        kind: "exited",
        code: 0,
      });
      wakeAfterJobCollect = Atomics.load(leaderState.wake, 0);
    } finally {
      inCollect = false;
    }
    return origCheck.call(this);
  });

  try {
    confirmDirectoryProcess(leader);
  } finally {
    checkSpy.mockRestore();
  }

  expect(jobCollected).toBe(true);
  expect(findDirectoryJob(root.directory, 2)).toBeUndefined();
  expect(findDirectoryProcess(root, leader.pid)).toBeUndefined();
  expect(findDirectoryProcess(root, orphan.pid)).toBeUndefined();
  expect(Atomics.load(leaderState.wake, 0)).toBeGreaterThan(wakeAfterJobCollect);
});

test("confirmDirectoryProcess is idempotent when called twice before collection", () => {
  const root = createWorkerProcessTransport({ capacity: 6 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leaderState = workerProcessState(leader);
  const child = {
    ...root,
    ...reserveDirectoryProcess(leader, 3, leader.pid, 2, root.pid, leaderState.jobSlot),
  };
  const childState = workerProcessState(child);
  claimOutcome(childState.signals.outcome, { kind: "exited", code: 0 });
  expect(controlLoad(directoryJob(root.directory, leaderState.jobSlot, 2).pending)).toBe(2);

  confirmDirectoryProcess(child);
  confirmDirectoryProcess(child);

  expect(controlLoad(directoryJob(root.directory, leaderState.jobSlot, 2).pending)).toBe(1);
  expect(controlLoad(childState.confirmed)).toBe(1);
  expect(controlLoad(childState.jobConfirmed)).toBe(1);
  expect(findDirectoryProcess(root, child.pid)?.pid).toBe(child.pid);
});

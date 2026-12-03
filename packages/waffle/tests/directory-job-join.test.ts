import { expect, test } from "bun:test";
import { TaggedCells, controlLoad } from "../proc/control.js";
import {
  confirmDirectoryProcess,
  directoryCapacity,
  directoryJob,
  directorySlots,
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

function thrown(attempt: () => unknown): ProcessError {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError);
    return error as ProcessError;
  }
  throw new Error("the attempt did not throw");
}

/** Spawn through the worker entry point and require a refusal that publishes nothing. */
function refusedWorkerSpawn(
  caller: WorkerProcessTransport,
  job: number,
  around: (spawn: () => void) => void = (spawn) => spawn(),
): ProcessError {
  const descriptors = new DescriptorTable();
  const posted: unknown[] = [];
  let error: ProcessError | undefined;
  try {
    const request = { executable: "next", argv: [], env: {}, cwd: "/", job, fds: [] };
    const client = processClient(caller, descriptors, posted);
    around(() => {
      error = thrown(() => client.spawn(caller.pid, request));
    });
    expect(posted).toEqual([]);
    return error!;
  } finally {
    descriptors.dispose();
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
  // The root joins, because the closure's SIGKILL would make a member caller report its exit.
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

test("a member caller killed by the join's own closing sweep still reports the closing job", () => {
  const root = createWorkerProcessTransport({ capacity: 5 });
  const owner = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leader = {
    ...root,
    ...reserveDirectoryProcess(owner, 3, owner.pid, 3, owner.pid, undefined, true, "caller-fatal"),
  };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 4, root.pid, 4, root.pid) };
  const error = refusedWorkerSpawn(leader, 3, (spawn) =>
    duringAllocation(
      workerProcessState(bystander).jobPending,
      // The owner's SIGKILL is published, but no sweep has closed its job yet.
      () => claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 }),
      spawn,
    ),
  );
  expect(error.errno).toBe(ProcessErrno.CHILD);
  expect(error.message).toBe("owned job is closing");
  // The join's sweep killed the caller only after the join had sampled it alive.
  expect(readOutcome(workerProcessState(leader).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
});

test("a full directory does not mask a completed job's refusal as retryable", () => {
  const root = createWorkerProcessTransport({ capacity: 2 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  // The job's only member is confirmed but unreaped, so the job is empty and both rows are full.
  confirmExit(leader);
  expectFullDirectory(root);
  const error = refusedWorkerSpawn(root, 2);
  expect(error.errno).toBe(ProcessErrno.CHILD);
  expect(error.message).toBe("job has completed or been collected");
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(0);
});

test("a full directory does not mask a closing caller-fatal job's refusal as retryable", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const owner = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const leader = {
    ...root,
    ...reserveDirectoryProcess(owner, 3, owner.pid, 3, owner.pid, undefined, true, "caller-fatal"),
  };
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 });
  settleDirectoryJobLifetimes(root.directory);
  expectFullDirectory(root);
  const error = refusedWorkerSpawn(root, 3);
  expect(error.errno).toBe(ProcessErrno.CHILD);
  expect(error.message).toBe("owned job is closing");
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(1);
});

test("a full directory does not mask a job that completes after the first admission check", () => {
  const root = createWorkerProcessTransport({ capacity: 2 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  expectFullDirectory(root);
  const error = refusedWorkerSpawn(root, 2, (spawn) =>
    // The admission check has just read pending == 1 when the last member is confirmed.
    pauseAtLoad(workerProcessState(leader).jobPending, () => confirmExit(leader), spawn, {
      live: true,
      after: true,
    }),
  );
  expect(error.errno).toBe(ProcessErrno.CHILD);
  expect(error.message).toBe("job has completed or been collected");
  expect(controlLoad(workerProcessState(leader).jobPending)).toBe(0);
});

test("a known job collected while the spawn allocates is reported as a collected job", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  expect(directorySlots(root.directory)).toHaveLength(3);
  const descriptors = new DescriptorTable();
  let waited: ProcessExit | null | undefined;
  try {
    const owner = processClient(root, descriptors);
    const error = refusedWorkerSpawn(root, 2, (spawn) =>
      duringAllocation(
        workerProcessState(bystander).jobPending,
        () => {
          // The wait wins: the job's last member is confirmed and its owner collects the job.
          confirmExit(leader);
          waited = owner.waitJob(root.pid, 2);
        },
        spawn,
      ),
    );
    expect(waited).toMatchObject({ kind: "exited", code: 0 });
    expect(error.errno).toBe(ProcessErrno.CHILD);
    expect(error.message).toBe("unknown or collected job");
  } finally {
    descriptors.dispose();
  }
});

test("a caller that dies before its target job is collected reports its own exit", () => {
  const root = createWorkerProcessTransport({ capacity: 5 });
  const caller = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const target = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 4, root.pid, 4, root.pid) };
  const descriptors = new DescriptorTable();
  let waited: ProcessExit | null | undefined;
  try {
    const owner = processClient(root, descriptors);
    const error = refusedWorkerSpawn(caller, 3, (spawn) =>
      duringAllocation(
        workerProcessState(bystander).jobPending,
        () => {
          // The caller is killed first. Only then is the target job emptied and collected.
          claimOutcome(workerProcessState(caller).signals.outcome, { kind: "signaled", code: 9 });
          confirmExit(target);
          waited = owner.waitJob(root.pid, 3);
        },
        spawn,
      ),
    );
    expect(waited).toMatchObject({ kind: "exited", code: 0 });
    expect(error.errno).toBe(ProcessErrno.SRCH);
    expect(error.message).toBe("process has exited");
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

test("a full directory keeps EAGAIN without sweeping an unrelated closing job", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const target = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const unrelated = unrelatedCallerFatalJob(root, 3);
  expectFullDirectory(root);
  const error = refusedWorkerSpawn(root, 2, (spawn) =>
    duringAllocation(
      unrelated.memberPending,
      // After the first admission sweep, the unrelated owner's SIGKILL is published unsettled.
      () =>
        claimOutcome(workerProcessState(unrelated.owner).signals.outcome, {
          kind: "signaled",
          code: 9,
        }),
      spawn,
    ),
  );
  expect(error.errno).toBe(ProcessErrno.AGAIN);
  expect(controlLoad(workerProcessState(target).jobPending)).toBe(1);
  // The capacity recheck read only its target, so the unrelated job closes on its next sweep.
  expect(controlLoad(unrelated.lifetime)).toBe(1);
  expect(readOutcome(unrelated.memberOutcome)).toBeNull();
  settleDirectoryJobLifetimes(root.directory);
  expect(controlLoad(unrelated.lifetime)).toBe(3);
  expect(readOutcome(unrelated.memberOutcome)).toMatchObject({ kind: "signaled", code: 9 });
});

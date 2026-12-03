import { expect, test } from "bun:test";
import { TaggedCells, controlLoad } from "../proc/control.js";
import {
  confirmDirectoryProcess,
  directoryCapacity,
  directorySlots,
  findDirectoryProcess,
  reserveDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../proc/directory.js";
import { claimOutcome } from "../proc/outcome.js";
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

function rootClient(
  root: WorkerProcessTransport,
  descriptors: DescriptorTable,
  posted: unknown[] = [],
) {
  return new WorkerProcessClient({
    transport: root,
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
  root: WorkerProcessTransport,
  job: number,
  around: (spawn: () => void) => void = (spawn) => spawn(),
): ProcessError {
  const descriptors = new DescriptorTable();
  const posted: unknown[] = [];
  let error: ProcessError | undefined;
  try {
    const request = { executable: "next", argv: [], env: {}, cwd: "/", job, fds: [] };
    const client = rootClient(root, descriptors, posted);
    around(() => {
      error = thrown(() => client.spawn(root.pid, request));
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
  const client = rootClient(root, descriptors);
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
  duringAllocation(
    workerProcessState(owner).jobPending,
    () => claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 }),
    () =>
      expect(() =>
        reserveDirectoryProcess(leader, 4, leader.pid, 3, owner.pid, leaderState.jobSlot),
      ).toThrow("owned job is closing"),
  );
  expect(controlLoad(leaderState.jobPending)).toBe(1);
  expect(findDirectoryProcess(root, 4)).toBeUndefined();
  // The refused row was released, so the last slot is free for an unrelated spawn.
  expect(reserveDirectoryProcess(root, 5, root.pid, 5, root.pid).pid).toBe(5);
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
    const owner = rootClient(root, descriptors);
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

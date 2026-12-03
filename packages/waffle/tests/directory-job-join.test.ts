import { expect, test } from "bun:test";
import { TaggedCells, controlLoad } from "../proc/control.js";
import {
  confirmDirectoryProcess,
  directorySlots,
  findDirectoryProcess,
  reserveDirectoryProcess,
} from "../proc/directory.js";
import { claimOutcome } from "../proc/outcome.js";
import { ProcessError, type ProcessExit } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
} from "../proc/worker-client.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";

/** Row allocation scans every published job's pending count before it claims a process row.
 * Loading the marker job's count therefore pauses a reservation inside its allocation step. */
function duringAllocation(marker: TaggedCells, race: () => void, reserve: () => void): void {
  const load = TaggedCells.prototype.load;
  let armed = true;
  TaggedCells.prototype.load = function (this: TaggedCells, index?: number): number {
    const hit = this.buffer === marker.buffer && this.byteOffset === marker.byteOffset;
    if (armed && hit) {
      armed = false;
      race();
    }
    return load.call(this, index);
  };
  try {
    reserve();
  } finally {
    TaggedCells.prototype.load = load;
  }
  expect(armed).toBe(false);
}

test("a spawn that fails allocation never makes its job look occupied to a nonblocking job wait", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, root.pid, 2, root.pid) };
  const bystander = { ...root, ...reserveDirectoryProcess(root, 3, root.pid, 3, root.pid) };
  const leaderState = workerProcessState(leader);
  const descriptors = new DescriptorTable();
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: createWorkerPipeCodec(),
    postMessage() {},
    prepareSpawn() {
      throw new Error("not spawned through the client");
    },
  });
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
      () =>
        expect(() =>
          reserveDirectoryProcess(leader, 4, leader.pid, 2, root.pid, leaderState.jobSlot),
        ).toThrow(ProcessError),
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

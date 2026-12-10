import { expect, test } from "bun:test";
import {
  Field,
  MAX_VALUE,
  OPERATION_BYTES,
  OPERATION_SLOTS,
  OperationCells,
} from "../browser/operations/cells.js";
import { OperationOwner, type OperationOwnerStart } from "../browser/operations/owner.js";
import { createOperationWriters } from "../browser/operations/writer.js";
import { observePipePoll } from "../browser/operations/guest.js";
import { DescriptorTable } from "../core/descriptors.js";
import { RIGHT_FD_READ, RIGHT_POLL_FD_READWRITE } from "../core/rights.js";
import { PipeController } from "../proc/pipes.js";

function setup(start?: OperationOwnerStart) {
  const live = new Map<number, { generation: number; captureId: number }>();
  const allocations: number[] = [];
  const owner = new OperationOwner(
    (length) => {
      allocations.push(length);
      return new SharedArrayBuffer(length);
    },
    ({ pid, generation, captureId }) => {
      const current = live.get(pid);
      return current?.generation === generation && current.captureId === captureId;
    },
    start,
  );
  function enroll(pid: number, generation = 1) {
    const binding = owner.enroll(pid, generation);
    if (binding) live.set(pid, { generation, captureId: binding.captureId });
    return binding;
  }
  function sample() {
    const snapshot = owner.snapshot();
    if (snapshot.status !== "recording") throw new Error("Expected a recording");
    return snapshot;
  }
  return { allocations, owner, live, enroll, sample };
}

test("snapshots are copies and leave confirmed counts unchanged by rescans and samples", () => {
  const { owner, enroll, sample, allocations } = setup();
  expect(owner.snapshot()).toEqual({ status: "empty" });
  expect(allocations).toEqual([]);
  const binding = enroll(22)!;
  expect(allocations).toEqual([OPERATION_BYTES]);
  const { pipe } = createOperationWriters(binding);
  pipe.begin();
  const row = sample().owned[0]!;
  expect(row.pipeReadWait?.active?.phase).toBe("waiting");
  expect(row.pipeReadWait?.completed).toBe(0);
  // The snapshot is a copy: a frozen one would throw here.
  const active: { elapsedMs: number | null } = row.pipeReadWait!.active!;
  active.elapsedMs = -1;
  expect(sample().owned[0]!.pipeReadWait?.active?.elapsedMs).not.toBe(-1);
  pipe.begin();
  pipe.settle("signalPending");
  pipe.settle("pollError");
  expect(sample().owned[0]!.pipeReadWait).toMatchObject({
    latest: { phase: "cancelled", reason: "signal-pending" },
    completed: 0,
    cancelled: 1,
    failed: 0,
  });
  expect(sample().owned[0]!.pipeReadWait).toEqual(sample().owned[0]!.pipeReadWait);
});

test("retirement uses the last stable sample and rejects every old writer after same-PID exec", () => {
  const { live, enroll, sample } = setup();
  const old = enroll(7)!;
  const cells = new OperationCells(old);
  const { pipe } = createOperationWriters(old);
  pipe.begin();
  pipe.settle("completed");
  pipe.begin();
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  // The producer died after publishing the odd edge and touching some payload cells.
  expect(cells.write(Field.sequence, 7)).toBe(true);
  expect(cells.write(Field.completed, 2)).toBe(true);
  expect(sample().owned[0]?.pipeReadWait).toBeUndefined();
  live.delete(7);
  const next = enroll(7, 2)!;
  expect(next.slot).toBe(old.slot);
  expect(next.captureId).not.toBe(old.captureId);
  for (const index of Object.values(Field)) expect(cells.write(index, 99)).toBe(false);
  createOperationWriters(next).pipe.begin();
  pipe.settle("completed");
  const { owned, departed } = sample();
  expect(owned[0]?.pipeReadWait).toMatchObject({ active: { phase: "waiting" }, completed: 0 });
  expect(departed[0]).toMatchObject({
    pid: 7,
    generation: 1,
    captureId: old.captureId,
    pipeReadWait: {
      latest: { phase: "completed" },
      retirement: { phase: "retired-unconfirmed" },
      completed: 1,
    },
  });
});

test("bounds backing, capture count and history, and saturates confirmed counts", () => {
  // A new owner counts its first refused image from zero.
  const fresh = setup();
  for (let pid = 1; pid <= OPERATION_SLOTS; pid++) expect(fresh.enroll(pid)).toBeDefined();
  expect(fresh.sample().skippedImages).toBe(0);
  expect(fresh.enroll(17)).toBeUndefined();
  expect(fresh.sample().skippedImages).toBe(1);
  // Two refusals short of the limit: the first counts one, the next two saturate.
  const { live, enroll, sample, allocations } = setup({ skippedImages: MAX_VALUE - 2 });
  const first = enroll(1)!;
  const cells = new OperationCells(first);
  for (let pid = 2; pid <= OPERATION_SLOTS; pid++) expect(enroll(pid)).toBeDefined();
  expect(enroll(17)).toBeUndefined();
  expect(sample().owned).toHaveLength(OPERATION_SLOTS);
  expect(sample().skippedImages).toBe(MAX_VALUE - 1);
  expect(enroll(17)).toBeUndefined();
  expect(enroll(17)).toBeUndefined();
  expect(sample().skippedImages).toBe(MAX_VALUE);
  expect(cells.write(Field.failed, MAX_VALUE)).toBe(true);
  const { pipe } = createOperationWriters(first);
  pipe.begin();
  pipe.settle("pollError");
  expect(sample().owned[0]?.pipeReadWait).toMatchObject({
    latest: { phase: "failed", reason: "poll-error" },
    failed: MAX_VALUE,
  });
  for (let pid = 1; pid <= OPERATION_SLOTS; pid++) live.delete(pid);
  for (let pid = 18; pid <= 21; pid++) {
    expect(enroll(pid)).toBeDefined();
    live.delete(pid);
  }
  const { owned, departed, skippedImages } = sample();
  expect(owned).toEqual([]);
  expect(departed).toHaveLength(OPERATION_SLOTS);
  expect(departed.at(0)?.pid).toBe(5);
  expect(departed.at(-1)?.pid).toBe(21);
  expect(skippedImages).toBe(MAX_VALUE);
  expect(allocations).toEqual([OPERATION_BYTES]);
});

test("an owner refuses a counter start outside the integers from 0 to MAX_VALUE", () => {
  for (const value of [Number.NaN, 1.5, -1, MAX_VALUE + 1, Number.POSITIVE_INFINITY]) {
    expect(() => setup({ captureId: value })).toThrow(RangeError);
    expect(() => setup({ skippedImages: value })).toThrow(RangeError);
  }
  expect(setup({ captureId: MAX_VALUE, skippedImages: MAX_VALUE }).enroll(1)).toBeUndefined();
});

test("the last capture tag works and enrollment stops before tag reuse", () => {
  const { enroll, sample } = setup({ captureId: MAX_VALUE - 1 });
  const binding = enroll(1)!;
  expect(binding.captureId).toBe(MAX_VALUE);
  createOperationWriters(binding).pipe.begin();
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  expect(enroll(2)).toBeUndefined();
});

test("the sequence limit leaves room to settle every published wait", () => {
  const { enroll, sample } = setup();
  const binding = enroll(1)!;
  const cells = new OperationCells(binding);
  expect(cells.write(Field.sequence, MAX_VALUE - 5)).toBe(true);
  const { pipe } = createOperationWriters(binding);

  pipe.begin();
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  pipe.settle("completed");
  expect(cells.read(Field.sequence)).toBe(MAX_VALUE - 1);
  expect(sample().owned[0]?.pipeReadWait?.completed).toBe(1);
  expect(sample().owned[0]?.pipeReadWait?.active).toBeUndefined();

  pipe.begin();
  pipe.settle("completed");
  expect(cells.read(Field.sequence)).toBe(MAX_VALUE - 1);
  expect(sample().owned[0]?.pipeReadWait?.completed).toBe(1);
});

test("zero-time, mixed, pre-entry, and write-end subscriptions leave the pipe recorder idle", () => {
  const { enroll, sample } = setup();
  const descriptors = new DescriptorTable();
  const pipe = new PipeController({ capacity: 8, relay: "manual" });
  const rights = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
  const readFd = descriptors.open(pipe.retain(1, "read"), rights, 0n);
  const writeFd = descriptors.open(pipe.retain(1, "write"), rights, 0n);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = new DataView(memory.buffer);
  const word = new Int32Array(new SharedArrayBuffer(4));
  const writers = createOperationWriters(enroll(1)!);
  let entered = false;
  const observer = observePipePoll({
    writer: writers.pipe,
    entered: () => entered,
    memory: () => memory,
    descriptors,
    checkActive: () => {},
    stopped: () => false,
  });
  const poll = observer.wrap(() => {
    observer.wait(0, word, 0);
    return 1;
  });
  try {
    view.setUint32(4, readFd, true);
    expect(poll(0, 1, -1, 64)).toBe(1);
    entered = true;
    expect(poll(0, 1, 0, 64)).toBe(1);
    expect(poll(0, 2, -1, 64)).toBe(1);
    view.setUint32(4, writeFd, true);
    expect(poll(0, 1, -1, 64)).toBe(1);
    expect(sample().owned[0]?.pipeReadWait).toEqual({ completed: 0, cancelled: 0, failed: 0 });
    view.setUint32(4, readFd, true);
    expect(poll(0, 1, -1, 64)).toBe(1);
    expect(sample().owned[0]?.pipeReadWait?.completed).toBe(1);
  } finally {
    descriptors.dispose();
    pipe.dispose();
  }
});

test("a recorder failure leaves the wait result and cleanup unchanged", () => {
  const { enroll, live, sample } = setup();
  const descriptors = new DescriptorTable();
  const pipe = new PipeController({ capacity: 8, relay: "manual" });
  const readFd = descriptors.open(
    pipe.retain(1, "read"),
    RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE,
    0n,
  );
  const memory = new WebAssembly.Memory({ initial: 1 });
  new DataView(memory.buffer).setUint32(4, readFd, true);
  const word = new Int32Array(new SharedArrayBuffer(4));
  const writers = createOperationWriters(enroll(1)!);
  const checkActive = () => {
    checks++;
  };
  let checks = 0;
  const observer = observePipePoll({
    writer: writers.pipe,
    entered: () => true,
    memory: () => memory,
    descriptors,
    checkActive,
    stopped: () => false,
  });
  const poll = observer.wrap(() => {
    observer.wait(0, word, 0);
    return -29;
  });
  expect(poll(0, 1, -1, 64)).toBe(-29);
  expect(sample().owned[0]?.pipeReadWait).toMatchObject({
    failed: 1,
    latest: { phase: "failed", reason: "poll-error" },
  });
  const write = OperationCells.prototype.write;
  OperationCells.prototype.write = function (index, value) {
    if (index === Field.active) throw new Error("injected recorder failure");
    return write.call(this, index, value);
  };
  try {
    expect(poll(0, 1, -1, 64)).toBe(-29);
    expect(checks).toBe(4);
  } finally {
    OperationCells.prototype.write = write;
    descriptors.dispose();
    pipe.dispose();
  }
  live.delete(1);
  expect(sample().departed[0]?.pipeReadWait).toMatchObject({
    completed: 0,
    cancelled: 0,
    failed: 1,
    latest: { phase: "failed", reason: "poll-error" },
  });
});

test("an optional backing allocation can fail without throwing from enrollment", () => {
  const owner = new OperationOwner(
    () => {
      throw new Error("allocation failed");
    },
    () => true,
  );
  expect(owner.enroll(1, 1)).toBeUndefined();
  expect(owner.snapshot()).toEqual({ status: "unavailable" });
});

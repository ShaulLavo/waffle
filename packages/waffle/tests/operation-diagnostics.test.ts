import { expect, test } from "bun:test";
import {
  ACKNOWLEDGED,
  Field,
  MAX_VALUE,
  OPERATION_BYTES,
  OPERATION_SLOTS,
  OperationCells,
  PIPE_OFFSET,
  RESOLVE_OFFSET,
} from "../browser/operations/cells.js";
import { OperationOwner, type OperationOwnerStart } from "../browser/operations/owner.js";
import { captureAcceptance, createOperationWriters } from "../browser/operations/writer.js";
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

test("correlates acceptance and leaves confirmed counts unchanged by rescans and samples", () => {
  const { owner, enroll, sample, allocations } = setup();
  expect(owner.snapshot()).toEqual({ status: "empty" });
  expect(allocations).toEqual([]);
  const binding = enroll(22)!;
  expect(allocations).toEqual([2560]);
  const { pipe, resolve } = createOperationWriters(binding);
  const accept = captureAcceptance(binding);
  pipe.begin(1);
  resolve.begin(42);
  accept(41);
  expect(sample().owned[0]!.pipeReadWait?.active?.phase).toBe("waiting");
  expect(sample().owned[0]!.fsResolve?.active?.phase).toBe("submitted");
  accept(42);
  const row = sample().owned[0]!;
  expect(row.fsResolve?.active?.phase).toBe("accepted");
  expect(row.fsResolve?.completed).toBe(0);
  // The snapshot is a copy: a frozen one would throw here.
  const active: { phase: string } = row.fsResolve!.active!;
  active.phase = "submitted";
  expect(sample().owned[0]!.fsResolve?.active?.phase).toBe("accepted");
  pipe.begin(1);
  pipe.settle("signalPending");
  pipe.settle("pollError");
  resolve.settle("resolveError");
  expect(sample().owned[0]!.fsResolve).toMatchObject({
    latest: { phase: "failed", reason: "resolve-error" },
    completed: 0,
    cancelled: 0,
    failed: 1,
  });
  expect(sample().owned[0]!.pipeReadWait).toMatchObject({
    latest: { phase: "cancelled", reason: "signal-pending" },
    completed: 0,
    cancelled: 1,
    failed: 0,
  });
});

test("retirement uses the last stable sample and rejects every old writer after same-PID exec", () => {
  const { live, enroll, sample } = setup();
  const old = enroll(7)!;
  const cells = new OperationCells(old);
  const { pipe, resolve } = createOperationWriters(old);
  pipe.begin(1);
  pipe.settle("completed");
  pipe.begin(1);
  resolve.begin(10);
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  // The producer died after publishing the odd edge and touching some payload cells.
  expect(cells.write(PIPE_OFFSET + Field.sequence, 7)).toBe(true);
  expect(cells.write(PIPE_OFFSET + Field.completed, 2)).toBe(true);
  expect(sample().owned[0]?.pipeReadWait).toBeUndefined();
  live.delete(7);
  const next = enroll(7, 2)!;
  expect(next.slot).toBe(old.slot);
  expect(next.captureId).not.toBe(old.captureId);
  for (let index = 0; index <= ACKNOWLEDGED; index++) expect(cells.write(index, 99)).toBe(false);
  captureAcceptance(old)(10);
  const nextWriters = createOperationWriters(next);
  nextWriters.resolve.begin(10);
  pipe.settle("completed");
  resolve.settle("completed");
  const { owned, departed } = sample();
  expect(owned[0]?.fsResolve?.active?.phase).toBe("submitted");
  expect(departed[0]).toMatchObject({
    pid: 7,
    generation: 1,
    captureId: old.captureId,
    pipeReadWait: {
      latest: { phase: "completed" },
      retirement: { phase: "retired-unconfirmed" },
      completed: 1,
    },
    fsResolve: { retirement: { phase: "retired-unconfirmed" }, completed: 0 },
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
  expect(cells.write(RESOLVE_OFFSET + Field.failed, MAX_VALUE)).toBe(true);
  createOperationWriters(first).resolve.submissionFailed("submissionError");
  expect(sample().owned[0]?.fsResolve).toMatchObject({
    latest: { phase: "failed", reason: "submission-error", elapsedMs: null },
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
  createOperationWriters(binding).pipe.begin(1);
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  expect(enroll(2)).toBeUndefined();
});

test("the sequence limit leaves room to settle every published wait", () => {
  const { enroll, sample } = setup();
  const binding = enroll(1)!;
  const cells = new OperationCells(binding);
  expect(cells.write(PIPE_OFFSET + Field.sequence, MAX_VALUE - 5)).toBe(true);
  expect(cells.write(RESOLVE_OFFSET + Field.sequence, MAX_VALUE - 3)).toBe(true);
  const { pipe, resolve } = createOperationWriters(binding);

  pipe.begin(1);
  expect(sample().owned[0]?.pipeReadWait?.active?.phase).toBe("waiting");
  pipe.settle("completed");
  expect(cells.read(PIPE_OFFSET + Field.sequence)).toBe(MAX_VALUE - 1);
  expect(sample().owned[0]?.pipeReadWait?.completed).toBe(1);
  expect(sample().owned[0]?.pipeReadWait?.active).toBeUndefined();

  resolve.begin(42);
  resolve.settle("completed");
  expect(cells.read(RESOLVE_OFFSET + Field.sequence)).toBe(MAX_VALUE - 3);
  expect(sample().owned[0]?.fsResolve).toEqual({ completed: 0, cancelled: 0, failed: 0 });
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
    if (index === PIPE_OFFSET + Field.active) throw new Error("injected recorder failure");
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

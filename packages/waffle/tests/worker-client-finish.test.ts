import { expect, spyOn, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { collectDirectoryProcess, confirmDirectoryProcess } from "../proc/directory.js";
import { claimOutcome, OutcomeCell, readOutcome } from "../proc/outcome.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";

const codec = {
  export(): never {
    throw new Error("unexpected descriptor export");
  },
  import(): never {
    throw new Error("unexpected descriptor import");
  },
  discard() {},
};

/** A parent client spawns one child row; the child gets its own client over that transport. */
function childClient(postMessage: (message: WorkerProcessMessage) => void = () => {}) {
  const descriptors = new DescriptorTable();
  let transport: WorkerProcessTransport | undefined;
  const parent = new WorkerProcessClient({
    transport: createWorkerProcessTransport({ capacity: 3 }),
    descriptors,
    codec,
    postMessage(message) {
      if (message.operation === "spawn") transport = message.transport;
    },
  });
  parent.spawn(parent.pid, {
    executable: "fixture",
    argv: [],
    env: {},
    cwd: "/",
    job: parent.job,
    fds: [],
  });
  if (!transport) throw new Error("missing child transport");
  const child = transport;
  const client = new WorkerProcessClient({
    transport: child,
    descriptors: new DescriptorTable(),
    codec,
    postMessage,
  });
  return {
    client,
    transport: child,
    state: workerProcessState(child),
    descriptors,
  };
}

/** The parent reaps and collects the child, as `wait` does once the outcome is published. */
function collect(transport: WorkerProcessTransport): void {
  confirmDirectoryProcess(transport);
  collectDirectoryProcess(transport);
}

/**
 * Collects the child at its `at`-th incarnation check that sees a selected outcome. The first is
 * the selecting claim's own check after its CAS; the next two are completion's first validity read.
 */
function collectAtSelectedCheck(pid: number, transport: WorkerProcessTransport, at: number) {
  const original = OutcomeCell.prototype.check;
  let seen = 0;
  let collecting = false;
  let collected = false;
  const spy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
    this: OutcomeCell,
  ) {
    const selected = (Atomics.load(this.cells, 0) & 3n) !== 0n;
    if (!collecting && !collected && this.pid === pid && selected && ++seen === at) {
      collecting = true;
      collect(transport);
      collecting = false;
      collected = true;
    }
    return original.call(this);
  });
  return { restore: () => spy.mockRestore(), collected: () => collected };
}

test("finish selects the exit and reports it once", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  try {
    expect(f.client.finish({ kind: "exited", code: 23 })).toEqual({
      kind: "exited",
      code: 23,
      status: 23,
    });
    expect(readOutcome(f.state.signals.outcome)).toEqual({
      kind: "exited",
      code: 23,
      status: 23,
    });
    expect(messages.filter((message) => message.operation === "exit")).toHaveLength(1);
  } finally {
    f.descriptors.dispose();
  }
});

test("finish returns an earlier winner instead of its own result", () => {
  const f = childClient();
  try {
    claimOutcome(f.state.signals.outcome, { kind: "signaled", code: 9 });
    expect(f.client.finish({ kind: "exited", code: 0 })).toEqual({
      kind: "signaled",
      code: 9,
      status: 137,
    });
  } finally {
    f.descriptors.dispose();
  }
});

for (const [at, point] of [
  [1, "inside the selecting claim"],
  [2, "between the claim and completion"],
  [3, "during completion's validity read"],
] as const)
  test(`finish returns the selected exit when the parent collects ${point}`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = collectAtSelectedCheck(f.state.pid, f.transport, at);
    try {
      expect(f.client.finish({ kind: "exited", code: 23 })).toEqual({
        kind: "exited",
        code: 23,
        status: 23,
      });
      expect(injection.collected()).toBe(true);
      // Nothing is reported for the slot's next occupant.
      expect(messages.filter((message) => message.operation === "exit")).toEqual([]);
    } finally {
      injection.restore();
      f.descriptors.dispose();
    }
  });

test("finish rethrows a completion callback failure even with a collection errno", () => {
  const failure = new ProcessError(ProcessErrno.CHILD, "callback failed");
  const f = childClient((message) => {
    if (message.operation === "exit") throw failure;
  });
  try {
    expect(() => f.client.finish({ kind: "exited", code: 1 })).toThrow(failure);
    // The incarnation is still live, so this was never a collection.
    expect(readOutcome(f.state.signals.outcome)).toEqual({
      kind: "exited",
      code: 1,
      status: 1,
    });
  } finally {
    f.descriptors.dispose();
  }
});

test("finish rethrows a collection error it cannot attribute to this incarnation", () => {
  const f = childClient();
  const original = OutcomeCell.prototype.check;
  const spy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
    this: OutcomeCell,
  ) {
    if (this.pid === f.state.pid) throw new ProcessError(ProcessErrno.SRCH, "injected");
    return original.call(this);
  });
  try {
    expect(() => f.client.finish({ kind: "exited", code: 1 })).toThrow("injected");
  } finally {
    spy.mockRestore();
    f.descriptors.dispose();
  }
});

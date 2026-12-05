import { expect, spyOn, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  reserveDirectoryProcess,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { captureNativeReturn } from "../proc/observation.js";
import { claimOutcome, OutcomeCell, readOutcome } from "../proc/outcome.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessClientOptions,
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

/**
 * A parent with room for exactly one child row, so a successor must reuse that slot. The child
 * joins the parent's job and gets its own client; its native return is captured up front, as
 * the process owner does when it reserves a child.
 */
function childClient(
  postMessage: (message: WorkerProcessMessage) => void = () => {},
  revokeProcess?: WorkerProcessClientOptions["revokeProcess"],
) {
  const descriptors = new DescriptorTable();
  const root = createWorkerProcessTransport({ capacity: 2 });
  const parent = workerProcessState(root);
  const identities = new ProcessIdentityAllocator(root.identity);
  const spawn = (): WorkerProcessTransport => ({
    ...reserveDirectoryProcess(
      root,
      identities.pid(),
      parent.pid,
      parent.job,
      parent.pid,
      parent.jobSlot,
    ),
    generation: 1,
    identity: root.identity,
    bindings: [],
    resources: [],
    cwd: "/",
  });
  const transport = spawn();
  const nativeReturn = captureNativeReturn(transport);
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    postMessage,
    revokeProcess,
  });
  return {
    client,
    transport,
    state: workerProcessState(transport),
    descriptors,
    spawn,
    nativeReturn,
  };
}

/** The parent reaps and collects the child, as `wait` does once the outcome is published. */
function collect(transport: WorkerProcessTransport): void {
  confirmDirectoryProcess(transport);
  collectDirectoryProcess(transport);
}

/**
 * Runs `onSelected` at the child's `at`-th incarnation check that sees a selected outcome. The
 * first is the selecting claim's own check after its CAS; the next two are completion's first
 * validity read.
 */
function atSelectedCheck(pid: number, at: number, onSelected: () => void) {
  const original = OutcomeCell.prototype.check;
  let seen = 0;
  let running = false;
  let ran = false;
  const spy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
    this: OutcomeCell,
  ) {
    const selected = (Atomics.load(this.cells, 0) & 3n) !== 0n;
    if (!running && !ran && this.pid === pid && selected && ++seen === at) {
      running = true;
      onSelected();
      running = false;
      ran = true;
    }
    return original.call(this);
  });
  return { restore: () => spy.mockRestore(), ran: () => ran };
}

type ExitNotice = Extract<WorkerProcessMessage, { targets: number[] }> & {
  operation: "exit";
};
function exits(messages: readonly WorkerProcessMessage[]): ExitNotice[] {
  return messages.filter((message): message is ExitNotice => message.operation === "exit");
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
    expect(exits(messages)).toHaveLength(1);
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

const points = [
  [1, "inside the selecting claim"],
  [2, "between the claim and completion"],
  [3, "during completion's validity read"],
] as const;

for (const [at, point] of points) {
  test(`finish returns the selected exit when the parent collects ${point}`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, at, () => collect(f.transport));
    try {
      expect(f.client.finish({ kind: "exited", code: 23 })).toEqual({
        kind: "exited",
        code: 23,
        status: 23,
      });
      expect(injection.ran()).toBe(true);
      // Nothing is reported for the slot's next occupant.
      expect(exits(messages)).toEqual([]);
    } finally {
      injection.restore();
      f.descriptors.dispose();
    }
  });

  test(`exit completes when the parent collects ${point}`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, at, () => collect(f.transport));
    try {
      f.client.exit(23);
      expect(injection.ran()).toBe(true);
      expect(exits(messages)).toEqual([]);
    } finally {
      injection.restore();
      f.descriptors.dispose();
    }
  });

  test(`defaultSignal completes when the parent collects ${point}`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, at, () => collect(f.transport));
    try {
      f.client.defaultSignal(f.state.pid, 15);
      expect(injection.ran()).toBe(true);
      expect(exits(messages)).toEqual([]);
    } finally {
      injection.restore();
      f.descriptors.dispose();
    }
  });
}

test("defaultSignal keeps its selection rules: an ignored default action selects nothing", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  try {
    f.client.defaultSignal(f.state.pid, 17);
    expect(readOutcome(f.state.signals.outcome)).toBeNull();
    expect(exits(messages)).toEqual([]);
    f.client.defaultSignal(f.state.pid, 15);
    expect(readOutcome(f.state.signals.outcome)).toEqual({
      kind: "signaled",
      code: 15,
      status: 143,
    });
    expect(exits(messages)).toHaveLength(1);
  } finally {
    f.descriptors.dispose();
  }
});

/** Collect the child, return its native row, and let a successor exit 42 in the same slot. */
function recycle(f: ReturnType<typeof childClient>) {
  collect(f.transport);
  f.nativeReturn();
  const successor = f.spawn();
  const state = workerProcessState(successor);
  expect(state.slot).toBe(f.state.slot);
  expect(state.pid).not.toBe(f.state.pid);
  claimOutcome(state.signals.outcome, { kind: "exited", code: 42 });
  return successor;
}

for (const reassigned of [false, true])
  test(`finish never adopts a successor's exit in the recycled slot (transport reassigned: ${reassigned})`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, 1, () => {
      const successor = recycle(f);
      if (reassigned) f.client.options.transport = successor;
    });
    try {
      expect(() => f.client.finish({ kind: "exited", code: 23 })).toThrow(
        "process incarnation was collected",
      );
      expect(injection.ran()).toBe(true);
      expect(exits(messages)).toEqual([]);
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

test("finish rethrows the exact error of a callback that collects the process and then fails", () => {
  const failure = new ProcessError(ProcessErrno.SRCH, "callback failed after collection");
  const holder: { transport?: WorkerProcessTransport } = {};
  const f = childClient((message) => {
    if (message.operation !== "exit") return;
    collect(holder.transport!);
    throw failure;
  });
  holder.transport = f.transport;
  try {
    let thrown: unknown;
    try {
      f.client.finish({ kind: "exited", code: 1 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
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

test("a call that starts after the incarnation was collected stays an error", () => {
  const f = childClient();
  try {
    claimOutcome(f.state.signals.outcome, { kind: "exited", code: 23 });
    collect(f.transport);
    expect(() => f.client.exit(99)).toThrow("process incarnation was collected");
    expect(() => f.client.finish({ kind: "exited", code: 99 })).toThrow(
      "process incarnation was collected",
    );
    expect(() => f.client.defaultSignal(f.state.pid, 15)).toThrow(
      "process incarnation was collected",
    );
  } finally {
    f.descriptors.dispose();
  }
});

test("a revocation hook that recycles the slot and reassigns the transport cannot redirect the exit notice", () => {
  const messages: WorkerProcessMessage[] = [];
  const holder: {
    f?: ReturnType<typeof childClient>;
    successor?: WorkerProcessTransport;
  } = {};
  const f = childClient(
    (message) => messages.push(message),
    () => {
      const fixture = holder.f!;
      holder.successor = recycle(fixture);
      fixture.client.options.transport = holder.successor;
    },
  );
  holder.f = f;
  try {
    expect(f.client.finish({ kind: "signaled", code: 15 })).toEqual({
      kind: "signaled",
      code: 15,
      status: 143,
    });
    expect(holder.successor).toBeDefined();
    expectOwnNotice(exits(messages), f);
  } finally {
    f.descriptors.dispose();
  }
});

/** Exactly one exit notice, naming the original incarnation by value in a frozen transport. */
function expectOwnNotice(notices: readonly ExitNotice[], f: ReturnType<typeof childClient>) {
  expect(notices).toHaveLength(1);
  const { transport, targets } = notices[0]!;
  expect(targets).toEqual([f.state.pid]);
  expect(Object.isFrozen(transport)).toBe(true);
  expect(transport.pid).toBe(f.state.pid);
  expect(transport.slot).toBe(f.state.slot);
  expect(transport.directory).toBe(f.transport.directory);
  expect(transport.lifetime).toBe(f.transport.lifetime);
}

test("a revocation hook that rebinds postMessage cannot take the exit notice", () => {
  const original: WorkerProcessMessage[] = [];
  const replacement: WorkerProcessMessage[] = [];
  const holder: { f?: ReturnType<typeof childClient> } = {};
  const f = childClient(
    (message) => original.push(message),
    () => {
      const fixture = holder.f!;
      recycle(fixture);
      fixture.client.options.postMessage = (message) => replacement.push(message);
    },
  );
  holder.f = f;
  try {
    expect(f.client.finish({ kind: "signaled", code: 15 }).code).toBe(15);
    expectOwnNotice(exits(original), f);
    expect(replacement).toEqual([]);
  } finally {
    f.descriptors.dispose();
  }
});

test("rebinding revokeProcess after creation cannot replace the revocation", () => {
  const revoked: { pid: number; transportPid: number }[] = [];
  const replaced: number[] = [];
  const f = childClient(
    () => {},
    (pid, transport) => revoked.push({ pid, transportPid: transport.pid }),
  );
  const injection = atSelectedCheck(f.state.pid, 1, () => {
    f.client.options.revokeProcess = (pid) => replaced.push(pid);
  });
  try {
    expect(f.client.finish({ kind: "signaled", code: 15 }).code).toBe(15);
    expect(injection.ran()).toBe(true);
    expect(revoked).toEqual([{ pid: f.state.pid, transportPid: f.state.pid }]);
    expect(replaced).toEqual([]);
  } finally {
    injection.restore();
    f.descriptors.dispose();
  }
});

test("a revocation hook that rewrites transport.pid in place cannot change the exit notice", () => {
  const messages: WorkerProcessMessage[] = [];
  const holder: { f?: ReturnType<typeof childClient> } = {};
  const f = childClient(
    (message) => messages.push(message),
    () => {
      const fixture = holder.f!;
      const successor = recycle(fixture);
      fixture.transport.pid = successor.pid;
    },
  );
  holder.f = f;
  try {
    expect(f.client.finish({ kind: "signaled", code: 15 }).code).toBe(15);
    expect(f.transport.pid).not.toBe(f.state.pid);
    expectOwnNotice(exits(messages), f);
  } finally {
    f.descriptors.dispose();
  }
});

/** Collect the child just before the client's first validity read of `pid`, the completion cutoff. */
function collectBeforeFirstValidity(pid: number, transport: WorkerProcessTransport) {
  const original = OutcomeCell.prototype.valid;
  let done = false;
  const spy = spyOn(OutcomeCell.prototype, "valid").mockImplementation(function (
    this: OutcomeCell,
  ) {
    if (!done && this.pid === pid) {
      done = true;
      collect(transport);
    }
    return original.call(this);
  });
  return { restore: () => spy.mockRestore(), ran: () => done };
}

test("the first validity read is the cutoff: collection before it keeps the error despite an earlier SIGKILL winner", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  claimOutcome(f.state.signals.outcome, { kind: "signaled", code: 9 });
  const injection = collectBeforeFirstValidity(f.state.pid, f.transport);
  try {
    expect(() => f.client.finish({ kind: "exited", code: 0 })).toThrow(
      "process incarnation was collected",
    );
    expect(injection.ran()).toBe(true);
    expect(exits(messages)).toEqual([]);
  } finally {
    injection.restore();
    f.descriptors.dispose();
  }
});

test("the first validity read is the cutoff: collection just after it returns the earlier SIGKILL winner", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  claimOutcome(f.state.signals.outcome, { kind: "signaled", code: 9 });
  // With the winner already selected, the first selected check is the claim's initial load.
  const injection = atSelectedCheck(f.state.pid, 1, () => collect(f.transport));
  try {
    expect(f.client.finish({ kind: "exited", code: 0 })).toEqual({
      kind: "signaled",
      code: 9,
      status: 137,
    });
    expect(injection.ran()).toBe(true);
    expect(exits(messages)).toEqual([]);
  } finally {
    injection.restore();
    f.descriptors.dispose();
  }
});

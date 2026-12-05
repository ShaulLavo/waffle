import { expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  reserveDirectoryProcess,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { captureNativeReturn } from "../proc/observation.js";
import { claimOutcome, OutcomeCell, readOutcome } from "../proc/outcome.js";
import { ExitCompletionError, ProcessErrno, ProcessError } from "../proc/types.js";
import { ProcessABI } from "../proc/abi.js";
import { TestVfs } from "./vfs-test-fs.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessClientOptions,
  type WorkerProcessMessage,
  type WorkerExitRequest,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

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
  const parentClient = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec,
    postMessage() {},
  });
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
    data: { filesystem: "child-filesystem" },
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
    parent: parentClient,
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

test("exit selects the exit and reports it once", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  try {
    expect(f.client.exit({ kind: "exited", code: 23 })).toEqual({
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

test("exit returns an earlier winner instead of its own result", () => {
  const f = childClient();
  try {
    claimOutcome(f.state.signals.outcome, { kind: "signaled", code: 9 });
    expect(f.client.exit({ kind: "exited", code: 0 })).toEqual({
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
  test(`exit returns the selected exit when the parent collects ${point}`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, at, () => collect(f.transport));
    try {
      expect(f.client.exit({ kind: "exited", code: 23 })).toEqual({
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
  test(`exit never adopts a successor's exit in the recycled slot (transport reassigned: ${reassigned})`, () => {
    const messages: WorkerProcessMessage[] = [];
    const f = childClient((message) => messages.push(message));
    const injection = atSelectedCheck(f.state.pid, 1, () => {
      const successor = recycle(f);
      if (reassigned) f.client.options.transport = successor;
    });
    try {
      expect(() => f.client.exit({ kind: "exited", code: 23 })).toThrow(
        "process incarnation was collected",
      );
      expect(injection.ran()).toBe(true);
      expect(exits(messages)).toEqual([]);
    } finally {
      injection.restore();
      f.descriptors.dispose();
    }
  });

test("exit rethrows a completion callback failure even with a collection errno", () => {
  const failure = new ProcessError(ProcessErrno.CHILD, "callback failed");
  const f = childClient((message) => {
    if (message.operation === "exit") throw failure;
  });
  try {
    expect(() => f.client.exit({ kind: "exited", code: 1 })).toThrow(failure);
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

test("exit rethrows the exact error of a callback that collects the process and then fails", () => {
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
      f.client.exit({ kind: "exited", code: 1 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
  } finally {
    f.descriptors.dispose();
  }
});

test("exit rethrows a collection error it cannot attribute to this incarnation", () => {
  const f = childClient();
  const original = OutcomeCell.prototype.check;
  const spy = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
    this: OutcomeCell,
  ) {
    if (this.pid === f.state.pid) throw new ProcessError(ProcessErrno.SRCH, "injected");
    return original.call(this);
  });
  try {
    expect(() => f.client.exit({ kind: "exited", code: 1 })).toThrow("injected");
  } finally {
    spy.mockRestore();
    f.descriptors.dispose();
  }
});

test("a call after collection returns the selected outcome until native return, then errors", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  try {
    claimOutcome(f.state.signals.outcome, { kind: "exited", code: 23 });
    collect(f.transport);
    const selected = { kind: "exited", code: 23, status: 23 } as const;
    expect(f.client.exit({ kind: "exited", code: 99 })).toEqual(selected);
    f.client.defaultSignal(f.state.pid, 15);
    expect(exits(messages)).toEqual([]);
    f.nativeReturn();
    expect(() => f.client.exit({ kind: "exited", code: 99 })).toThrow(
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
    expect(f.client.exit({ kind: "signaled", code: 15 })).toEqual({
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
    expect(f.client.exit({ kind: "signaled", code: 15 }).code).toBe(15);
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
    expect(f.client.exit({ kind: "signaled", code: 15 }).code).toBe(15);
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
    expect(f.client.exit({ kind: "signaled", code: 15 }).code).toBe(15);
    expect(f.transport.pid).not.toBe(f.state.pid);
    expectOwnNotice(exits(messages), f);
  } finally {
    f.descriptors.dispose();
  }
});

test("exit returns SIGKILL when the parent selected it and reaped the child before the call", () => {
  const messages: WorkerProcessMessage[] = [];
  const f = childClient((message) => messages.push(message));
  try {
    claimOutcome(f.state.signals.outcome, { kind: "signaled", code: 9 });
    confirmDirectoryProcess(f.transport);
    expect(f.parent.wait(f.parent.pid, f.state.pid)).toMatchObject({ kind: "signaled", code: 9 });
    expect(f.client.exit({ kind: "exited", code: 0 })).toEqual({
      kind: "signaled",
      code: 9,
      status: 137,
    });
    expect(exits(messages)).toEqual([]);
  } finally {
    f.descriptors.dispose();
  }
});

test("the revocation hook receives the client's transport with its adapter data", () => {
  const seen: unknown[] = [];
  const f = childClient(
    () => {},
    (_pid, transport) => seen.push(transport.data),
  );
  try {
    f.client.exit({ kind: "signaled", code: 15 });
    expect(seen).toEqual([{ filesystem: "child-filesystem" }]);
  } finally {
    f.descriptors.dispose();
  }
});

test("a throwing revocation hook still lets the exit notice through, then propagates", () => {
  const messages: WorkerProcessMessage[] = [];
  const failure = new Error("revocation failed");
  const f = childClient(
    (message) => messages.push(message),
    () => {
      throw failure;
    },
  );
  try {
    expect(() => f.client.exit({ kind: "signaled", code: 15 })).toThrow(failure);
    expectOwnNotice(exits(messages), f);
  } finally {
    f.descriptors.dispose();
  }
});

test("a throwing revocation hook and a throwing exit notice both propagate", () => {
  const revocation = new Error("revocation failed");
  const notice = new Error("exit notice failed");
  const f = childClient(
    (message) => {
      if (message.operation === "exit") throw notice;
    },
    () => {
      throw revocation;
    },
  );
  try {
    let thrown: unknown;
    try {
      f.client.exit({ kind: "signaled", code: 15 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ExitCompletionError);
    expect((thrown as ExitCompletionError).errors).toEqual([revocation, notice]);
    expect((thrown as ExitCompletionError).notice).toBe(notice);
  } finally {
    f.descriptors.dispose();
  }
});

test("ABI default_signal returns the exit notice's errno when the hook and the notice both fail", () => {
  const f = childClient(
    (message) => {
      if (message.operation === "exit") throw new ProcessError(ProcessErrno.SRCH, "notice failed");
    },
    () => {
      throw new ProcessError(ProcessErrno.BADF, "revocation failed");
    },
  );
  const fs = new TestVfs();
  try {
    const abi = new ProcessABI({
      processIdentity: f.client.processIdentity,
      memory: new WebAssembly.Memory({ initial: 1 }),
      descriptors: f.descriptors,
      fs,
      pid: f.client.pid,
      service: f.client,
      signals: f.client.signals,
      wake: f.client.wake,
    });
    expect(abi.imports.default_signal!(15)).toBe(-ProcessErrno.SRCH);
    expect(readOutcome(f.state.signals.outcome)).toEqual({
      kind: "signaled",
      code: 15,
      status: 143,
    });
  } finally {
    fs.close();
    f.descriptors.dispose();
  }
});

test("exit validates its request before selecting anything", () => {
  const f = childClient();
  try {
    for (const code of [0, 19, 65])
      expect(() => f.client.exit({ kind: "signaled", code })).toThrow(ProcessError);
    expect(() =>
      f.client.exit({ kind: "start-failed", code: 0 } as unknown as WorkerExitRequest),
    ).toThrow(ProcessError);
    expect(() => f.client.exit({ kind: "exited", code: 1.5 })).toThrow(ProcessError);
    expect(readOutcome(f.state.signals.outcome)).toBeNull();
  } finally {
    f.descriptors.dispose();
  }
});

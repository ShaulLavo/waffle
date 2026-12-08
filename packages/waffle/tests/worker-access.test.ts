import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { EXEC_ACCESS_CELL, EXEC_ACCESS_COMPLETION_BYTES, ExecAccessState } from "../proc/exec.js";
import { MAX_ACTIVE_EXEC_ACCESS } from "../proc/exec-access.js";
import { ProcessErrno } from "../proc/types.js";
import type { WorkerProcessMessage } from "../proc/worker-client.js";
import { TestVfs as MemFS } from "./vfs-test-fs.js";
import { isolatedProcess } from "./fixtures/isolated-process.js";

const isolated = await isolatedProcess();
const Atomics = isolated.atomics;
const { ExecutableRegistry } = isolated.load<typeof import("../proc/registry.js")>("registry");
const { ProcessSupervisor } = isolated.load<typeof import("../proc/supervisor.js")>("supervisor");
const { WorkerProcessBroker } =
  isolated.load<typeof import("../proc/worker-broker.js")>("worker-broker");
const { WorkerProcessClient, createWorkerProcessTransport, workerProcessState } =
  isolated.load<typeof import("../proc/worker-client.js")>("worker-client");

function gate() {
  return Promise.withResolvers<void>();
}

function createFixture() {
  const fs = new MemFS();
  fs.mkdirp("/bin/dir");
  fs.writeFile("/bin/guest", new Uint8Array());
  fs.writeFile("/bin/plain", new Uint8Array());
  let lookupGate: ReturnType<typeof gate> | undefined;
  let startedCount = 0;
  const startedWaiters = new Set<() => void>();
  let abortedSignals = 0;
  const registered = new Map<string, unknown>();

  const lookupEntry = async (path: string) => {
    startedCount++;
    for (const notify of startedWaiters) notify();
    if (lookupGate) {
      await lookupGate.promise;
    }
    const components = path.split("/").filter(Boolean);
    const current: string[] = [];
    for (const component of components) {
      if (fs.lookup(`/${current.join("/")}`)?.kind !== "dir") throw { errno: 54 };
      if (component === "..") current.pop();
      else if (component !== ".") current.push(component);
      if (!fs.lookup(`/${current.join("/")}`)) return undefined;
    }
    const absolute = `/${current.join("/")}`;
    const entry = fs.lookup(absolute);
    if (!entry) return undefined;
    if (entry.kind !== "file") throw { errno: 2 };
    return {
      path: absolute,
      fileIdentity: `mock:${absolute}`,
      contentVersion: "mock:c:1",
      metadataVersion: "mock:m:1",
      entryVersion: `mock:e:${absolute}`,
      size: 0,
      prefix: new Uint8Array(0),
    };
  };

  const registry = new ExecutableRegistry({
    bindings: {
      rebindEpoch: 0,
      hasPath: (p: string) => registered.has(p),
      lookup: (fileId: string) => registered.get(fileId.slice("mock:".length)),
      hasPendingFence: () => false,
      isSnapshotUnstable: () => false,
      awaitPendingFence: () => undefined,
    } as never,
    probe: lookupEntry,
    acquireLease: async (path: string) => {
      const hit = await lookupEntry(path);
      if (!hit) return undefined;
      return {
        ...hit,
        retain() {},
        readAll: async () => new Uint8Array(0),
        release() {},
      };
    },
    compileRawWasm: async () => {
      throw new Error("unused");
    },
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: {
      kind: "guest",
      threads: "refuse",
      launch() {
        throw new Error("unused");
      },
    },
  });
  const origCheck = registry.check.bind(registry);
  registry.check = (name, cwd, assertActive, commandPrograms, cwdContext, signal) => {
    signal?.addEventListener(
      "abort",
      () => {
        abortedSignals++;
      },
      { once: true },
    );
    return origCheck(name, cwd, assertActive, commandPrograms, cwdContext, signal);
  };
  registered.set("/bin/guest", {
    adapter: "test",
    interruptible: false,
    module: () => {
      throw new Error("queries never load modules");
    },
  });

  const supervisor = new ProcessSupervisor({
    registry,
    launch() {
      throw new Error("queries never launch");
    },
  });
  const transport = createWorkerProcessTransport();
  const state = workerProcessState(transport);
  supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  });
  const descriptors = new DescriptorTable();
  const messages: WorkerProcessMessage[] = [];
  const codec = {
    export() {
      throw new Error("unexpected descriptor");
    },
    import() {
      throw new Error("unexpected descriptor");
    },
    discard() {},
  };
  const broker = new WorkerProcessBroker({ supervisor: () => Promise.resolve(supervisor), codec });
  broker.adoptRoot(transport);
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    postMessage: (message) => messages.push(structuredClone(message)),
  });

  return {
    supervisor,
    broker,
    client,
    transport,
    messages,
    registry,
    fs,
    unregister: (path: string) => registered.delete(path),
    startedCount: () => startedCount,
    abortedSignals: () => abortedSignals,
    defer() {
      lookupGate = gate();
      const waitStarted = (targetCount: number) =>
        new Promise<void>((resolve) => {
          if (startedCount >= targetCount) return resolve();
          const check = () => {
            if (startedCount < targetCount) return;
            startedWaiters.delete(check);
            resolve();
          };
          startedWaiters.add(check);
        });
      return {
        release: () => {
          lookupGate?.resolve();
          lookupGate = undefined;
        },
        started: waitStarted(startedCount + 1),
        waitStarted,
      };
    },
    deliver: () =>
      Promise.all(messages.splice(0).map((message) => broker.handle(message, client.pid))),
    close() {
      lookupGate?.resolve();
      broker.dispose();
      supervisor.dispose();
      descriptors.dispose();
      fs.close();
    },
  };
}

for (const [path, expected] of [
  ["guest", 0],
  ["/bin/guest", 0],
  ["missing", -44],
  ["plain", -45],
  ["dir", -2],
  ["/bin/guest/../guest", -54],
  ["/missing/../bin/guest", -44],
] as const) {
  test(`WorkerProcessBroker exec-access query ${path} returns ${expected} and wakes`, async () => {
    const f = createFixture();
    try {
      const ticket = f.client.requestExecAccess(f.client.pid, path, "/bin");
      expect(ticket.poll()).toBeUndefined();
      const seqBefore = Atomics.load(f.client.wake, 0);
      await f.deliver();
      expect(Atomics.load(f.client.wake, 0)).toBeGreaterThan(seqBefore);
      expect(ticket.poll()).toBe(expected);
      expect(Array.from(f.supervisor.table.values())).toHaveLength(1);
    } finally {
      f.close();
    }
  });
}

test("WorkerProcessClient reuses its 8-byte SAB after DONE and allocates a fresh SAB after cancel", async () => {
  const f = createFixture();
  try {
    const t1 = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    const m1 = f.messages[0]!;
    if (m1.operation !== "exec-access") throw new Error("expected exec-access");
    const sab1 = m1.completion;
    expect(sab1.byteLength).toBe(EXEC_ACCESS_COMPLETION_BYTES);
    await f.deliver();
    expect(t1.poll()).toBe(0);

    // Completed cell is reused on the next call (same backing memory across structuredClone).
    const t2 = f.client.requestExecAccess(f.client.pid, "missing", "/bin");
    const m2 = f.messages[0]!;
    if (m2.operation !== "exec-access") throw new Error("expected exec-access");
    Atomics.store(new Int32Array(sab1), EXEC_ACCESS_CELL.RESULT, 12345);
    expect(Atomics.load(new Int32Array(m2.completion), EXEC_ACCESS_CELL.RESULT)).toBe(12345);
    // Cancel before broker handles m2 -> detaches sab1 so m3 gets a fresh backing SAB!
    expect(t2.cancel()).toBeUndefined();
    expect(Atomics.load(new Int32Array(sab1), EXEC_ACCESS_CELL.STATE)).toBe(
      ExecAccessState.CANCELLED,
    );

    const t3 = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    const m3 = f.messages[1]!;
    if (m3.operation !== "exec-access") throw new Error("expected exec-access");
    expect(Atomics.load(new Int32Array(m3.completion), EXEC_ACCESS_CELL.RESULT)).toBe(0);
    Atomics.store(new Int32Array(sab1), EXEC_ACCESS_CELL.RESULT, 54321);
    expect(Atomics.load(new Int32Array(m3.completion), EXEC_ACCESS_CELL.RESULT)).toBe(0);
    await f.deliver();
    expect(t3.poll()).toBe(0);
  } finally {
    f.close();
  }
});

test("per-pid in-flight cap counts settling cancelled queries and returns -EAGAIN with wake when full", async () => {
  const f = createFixture();
  const deferred = f.defer();
  let inFlightHandlers: Promise<void>[] = [];
  try {
    // Submit MAX_ACTIVE_EXEC_ACCESS (8) queries paused in VFS and cancel all 8 on the client side.
    const tickets = [];
    for (let i = 0; i < MAX_ACTIVE_EXEC_ACCESS; i++) {
      const ticket = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
      tickets.push(ticket);
      const msg = f.messages.shift()!;
      inFlightHandlers.push(f.broker.handle(msg, f.client.pid));
      // Wait for VFS lookup to enter the paused gate before cancelling!
      await deferred.waitStarted(i + 1);
      expect(ticket.cancel()).toBeUndefined();
    }
    expect(f.startedCount()).toBe(MAX_ACTIVE_EXEC_ACCESS);

    // 9th query hits the cap even though all 8 earlier cells are CANCELLED, and MUST wake with -EAGAIN!
    const overflow = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    const wakeBefore = Atomics.load(f.client.wake, 0);
    await f.deliver();
    expect(overflow.poll()).toBe(-ProcessErrno.AGAIN);
    expect(Atomics.load(f.client.wake, 0)).toBeGreaterThan(wakeBefore);

    // Once the 8 settling VFS queries finish, capacity frees and the next query succeeds.
    deferred.release();
    await Promise.all(inFlightHandlers);
    inFlightHandlers = [];
    const recovered = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    await f.deliver();
    expect(recovered.poll()).toBe(0);
  } finally {
    deferred.release();
    await Promise.allSettled(inFlightHandlers);
    f.close();
  }
});

for (const ending of ["exit", "signal", "dispose"] as const) {
  test(`broker ${ending} aborts in-flight exec-access lookup and wakes waiting cell with -ESRCH`, async () => {
    const f = createFixture();
    const deferred = f.defer();
    let delivery: Promise<unknown> | undefined;
    try {
      const ticket = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
      const wakeBefore = Atomics.load(f.client.wake, 0);
      delivery = f.deliver();
      await deferred.started;
      if (ending === "exit") f.supervisor.exit(f.client.pid, 0);
      else if (ending === "signal") f.supervisor.kill(f.client.pid, 9);
      else f.broker.dispose();
      await delivery;
      expect(f.abortedSignals()).toBeGreaterThanOrEqual(1);
      expect(ticket.poll()).toBe(-ProcessErrno.SRCH);
      expect(Atomics.load(f.client.wake, 0)).toBeGreaterThan(wakeBefore);
    } finally {
      deferred.release();
      await delivery;
      f.close();
    }
  });
}

test("every broker refusal path wakes and invalid SAB shapes are rejected safely", async () => {
  const f = createFixture();
  try {
    const sendRaw = async (
      overrides: Partial<Extract<WorkerProcessMessage, { operation: "exec-access" }>>,
      senderPid = f.client.pid,
    ) => {
      const completion =
        overrides.completion ?? new SharedArrayBuffer(EXEC_ACCESS_COMPLETION_BYTES);
      const wakeBefore = Atomics.load(f.client.wake, 0);
      await f.broker.handle(
        {
          type: "runtime-proc",
          operation: "exec-access",
          transport: f.transport,
          path: "guest",
          cwd: "/bin",
          ...overrides,
          completion,
        },
        senderPid,
      );
      return {
        cells: completion instanceof SharedArrayBuffer ? new Int32Array(completion) : undefined,
        woke: Atomics.load(f.client.wake, 0) > wakeBefore,
      };
    };

    // Invalid path / cwd -> -EINVAL (-28) + wake
    for (const bad of [
      { path: "", cwd: "/bin" },
      { path: "a\0b", cwd: "/bin" },
      { path: "guest", cwd: "relative" },
      { path: "guest", cwd: "/bin\0" },
    ]) {
      const res = await sendRaw(bad);
      expect(Atomics.load(res.cells!, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
      expect(Atomics.load(res.cells!, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.INVAL);
      expect(res.woke).toBe(true);
    }

    // Foreign sender PID -> -ESRCH (-71) + wake
    const foreignPid = await sendRaw({}, f.client.pid + 1);
    expect(Atomics.load(foreignPid.cells!, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
    expect(Atomics.load(foreignPid.cells!, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.SRCH);
    expect(foreignPid.woke).toBe(true);

    // Wrong directory -> -ESRCH (-71)
    const foreignDir = await sendRaw({
      transport: createWorkerProcessTransport({ pid: f.client.pid }),
    });
    expect(Atomics.load(foreignDir.cells!, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
    expect(Atomics.load(foreignDir.cells!, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.SRCH);

    // Stale generation -> -ESRCH (-71) + wake
    const staleGen = await sendRaw({
      transport: { ...f.transport, generation: f.transport.generation + 1 },
    });
    expect(Atomics.load(staleGen.cells!, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
    expect(Atomics.load(staleGen.cells!, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.SRCH);
    expect(staleGen.woke).toBe(true);

    // Invalid SAB shapes (wrong byte length or non-SAB) do not throw
    await expect(
      f.broker.handle(
        {
          type: "runtime-proc",
          operation: "exec-access",
          transport: f.transport,
          path: "guest",
          cwd: "/bin",
          completion: new SharedArrayBuffer(4),
        },
        f.client.pid,
      ),
    ).resolves.toBeUndefined();
    await expect(
      f.broker.handle(
        {
          type: "runtime-proc",
          operation: "exec-access",
          transport: f.transport,
          path: "guest",
          cwd: "/bin",
          completion: {} as SharedArrayBuffer,
        },
        f.client.pid,
      ),
    ).resolves.toBeUndefined();

    // Duplicate rejected message cannot overwrite an already-published result.
    const ticket = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    const dup = structuredClone(f.messages[0]!);
    await f.deliver();
    expect(ticket.poll()).toBe(0);
    await f.broker.handle(dup, f.client.pid + 1);
    expect(ticket.poll()).toBe(0);
  } finally {
    f.close();
  }
});

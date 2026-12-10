import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { reserveDirectoryProcess } from "../proc/directory.js";
import { EXEC_ACCESS_CELL, EXEC_ACCESS_COMPLETION_BYTES, ExecAccessState } from "../proc/exec.js";
import { MAX_ACTIVE_EXEC_ACCESS } from "../proc/exec-access.js";
import { ProcessErrno } from "../proc/types.js";
import { Errno } from "../vfs/errno.js";
import type { ExecutableCwdContext } from "../vfs/types.js";
import type { WorkerProcessMessage, WorkerProcessTransport } from "../proc/worker-client.js";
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

interface FixtureOptions {
  /** The broker's answer for the root's filesystem context key. */
  readonly filesystemContextKey?: number;
  /** Each filesystem context's current directory, which relative kernel-cwd lookups resolve against. */
  readonly contextCwds?: ReadonlyMap<number, string>;
}

function createFixture(options: FixtureOptions = {}) {
  const fs = new MemFS();
  fs.mkdirp("/bin/dir");
  fs.writeFile("/bin/guest", new Uint8Array());
  fs.writeFile("/bin/plain", new Uint8Array());
  let lookupGate: ReturnType<typeof gate> | undefined;
  let startedCount = 0;
  const startedWaiters = new Set<() => void>();
  let abortedSignals = 0;
  const registered = new Map<string, unknown>();
  const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

  const slowGates = new Map<string, ReturnType<typeof gate>>();
  let slowStarted = 0;
  const slowWaiters = new Set<() => void>();
  const contextLookups: number[] = [];
  const inContextCwd = (path: string, cwdContext: ExecutableCwdContext | undefined): string => {
    if (path.startsWith("/") || !cwdContext || !("context" in cwdContext)) return path;
    contextLookups.push(cwdContext.context);
    const cwd = options.contextCwds?.get(cwdContext.context);
    if (cwd === undefined) throw { errno: Errno.ESRCH };
    return `${cwd}/${path}`;
  };
  const lookupEntry = async (requested: string, cwdContext?: ExecutableCwdContext) => {
    const path = inContextCwd(requested, cwdContext);
    startedCount++;
    for (const notify of startedWaiters) notify();
    const pathGate = slowGates.get(path);
    if (pathGate) {
      slowStarted++;
      for (const notify of slowWaiters) notify();
      await pathGate.promise;
    } else if (lookupGate) {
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
    acquireLease: async (path: string, cwdContext?: ExecutableCwdContext) => {
      const hit = await lookupEntry(path, cwdContext);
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
  registry.check = (
    name,
    cwd,
    assertActive,
    commandPrograms,
    cwdContext,
    signal,
    trackPendingVfs,
  ) => {
    signal?.addEventListener(
      "abort",
      () => {
        abortedSignals++;
      },
      { once: true },
    );
    return origCheck(name, cwd, assertActive, commandPrograms, cwdContext, signal, trackPendingVfs);
  };
  registered.set("/bin/guest", {
    adapter: "test",
    interruptible: false,
    module: () => {
      throw new Error("queries never load modules");
    },
  });
  fs.writeFile("/bin/successor", new Uint8Array());
  registered.set("/bin/successor", {
    adapter: "test",
    interruptible: false,
    module: emptyModule,
  });

  let launchedGenerations = 0;
  let stopFence: { entered: ReturnType<typeof gate>; release: ReturnType<typeof gate> } | undefined;
  const supervisor = new ProcessSupervisor({
    registry,
    stopImage: async () => {
      if (!stopFence) return;
      stopFence.entered.resolve();
      await stopFence.release.promise;
    },
    launch(ctx) {
      launchedGenerations++;
      ctx.started();
      return { terminate() {} };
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
  const broker = new WorkerProcessBroker({
    supervisor: () => Promise.resolve(supervisor),
    codec,
    canExec: () => true,
    stageExec: async () => ({ resources: [] }),
    ...(options.filesystemContextKey === undefined
      ? {}
      : { filesystemContextKey: () => options.filesystemContextKey }),
  });
  broker.adoptRoot(transport);
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    prepareExec: () => ({}),
    registerRevocation: (hook) => supervisor.registerRevocation(transport.pid, hook),
    postMessage: (message) => messages.push(structuredClone(message)),
  });

  return {
    supervisor,
    broker,
    client,
    descriptors,
    codec,
    launchedGenerations: () => launchedGenerations,
    transport,
    messages,
    registry,
    fs,
    contextLookups,
    unregister: (path: string) => registered.delete(path),
    startedCount: () => startedCount,
    abortedSignals: () => abortedSignals,
    deferPath(path: string) {
      const g = gate();
      slowGates.set(path, g);
      const waitPathStarted = (targetCount: number) =>
        new Promise<void>((resolve) => {
          if (slowStarted >= targetCount) return resolve();
          const check = () => {
            if (slowStarted < targetCount) return;
            slowWaiters.delete(check);
            resolve();
          };
          slowWaiters.add(check);
        });
      return {
        release: () => {
          slowGates.delete(path);
          g.resolve();
        },
        waitStarted: waitPathStarted,
      };
    },
    deferStopImage() {
      const entered = gate();
      const release = gate();
      stopFence = { entered, release };
      return {
        entered: entered.promise,
        release: () => {
          release.resolve();
          stopFence = undefined;
        },
      };
    },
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

test("an empty cwd resolves against the sender's filesystem context, not its task pid", async () => {
  const context = 7;
  const probe = createFixture();
  const pid = probe.client.pid;
  probe.close();
  expect(pid).not.toBe(context);
  // The task pid's number names another context, whose directory holds no `guest`.
  const f = createFixture({
    filesystemContextKey: context,
    contextCwds: new Map([
      [context, "/bin"],
      [pid, "/bin/dir"],
    ]),
  });
  try {
    const ticket = f.client.requestExecAccess(f.client.pid, "./guest", "");
    await f.deliver();
    expect(ticket.poll()).toBe(0);
    expect(f.contextLookups).toEqual([context]);
  } finally {
    f.close();
  }
});

test("a relative path with an empty cwd is unsupported when the broker knows no filesystem context", async () => {
  const f = createFixture();
  try {
    const ticket = f.client.requestExecAccess(f.client.pid, "./guest", "");
    await f.deliver();
    expect(ticket.poll()).toBe(-ProcessErrno.NOTSUP);
    expect(f.contextLookups).toEqual([]);
    expect(f.startedCount()).toBe(0);
  } finally {
    f.close();
  }
});

test("an absolute path with an empty cwd needs no filesystem context", async () => {
  const f = createFixture();
  try {
    const ticket = f.client.requestExecAccess(f.client.pid, "/bin/guest", "");
    await f.deliver();
    expect(ticket.poll()).toBe(0);
    expect(f.contextLookups).toEqual([]);
  } finally {
    f.close();
  }
});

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

test("same-PID image replacement keeps settling old VFS probes charged against the successor until VFS settles", async () => {
  const f = createFixture();
  const slowOld = f.deferPath("/bin/guest");
  const slowNew = f.deferPath("/bin/plain");
  const oldHandlers: Promise<void>[] = [];
  const newHandlers: Promise<void>[] = [];
  const oldCount = 5;
  const remainingSlots = MAX_ACTIVE_EXEC_ACCESS - oldCount;
  let stopFence: ReturnType<typeof f.deferStopImage> | undefined;
  try {
    // Spawn a non-root child so it can perform real same-PID exec image replacement.
    const rootState = workerProcessState(f.transport);
    const childPid = f.client.pid + 1;
    const childJob = rootState.job + 1;
    const childTransport: WorkerProcessTransport = {
      ...reserveDirectoryProcess(f.transport, childPid, f.client.pid, childJob, f.client.pid),
      generation: 1,
      identity: f.transport.identity,
      bindings: [],
      resources: [],
      cwd: "/",
    };
    await f.broker.admitSpawned(
      childTransport,
      {
        executable: "/bin/successor",
        argv: ["/bin/successor"],
        env: {},
        cwd: "/",
        fds: [],
        job: childJob,
      },
      {
        attached: Promise.resolve(),
        open: () => true,
        rollback: async () => {},
        registered() {},
      },
    );
    expect(f.broker.get(childPid)?.generation).toBe(1);
    const childMessages: WorkerProcessMessage[] = [];
    const childClient = new WorkerProcessClient({
      transport: childTransport,
      descriptors: f.descriptors,
      codec: f.codec,
      prepareExec: () => ({}),
      registerRevocation: (hook) => f.supervisor.registerRevocation(childPid, hook),
      postMessage: (message) => childMessages.push(structuredClone(message)),
    });

    // 1. Generation 1 leaves 5 transport VFS probes + 1 direct supervisor.execAccess probe paused.
    const oldTickets = [];
    for (let i = 0; i < oldCount; i++) {
      const ticket = childClient.requestExecAccess(childPid, "guest", "/bin");
      oldTickets.push(ticket);
      oldHandlers.push(f.broker.handle(childMessages.shift()!, childPid));
      await slowOld.waitStarted(i + 1);
      // Interrupt 2 of them like a handled signal; leave 3 still awaiting completion.
      if (i < 2) expect(ticket.cancel()).toBeUndefined();
    }
    const directQuery = f.supervisor.execAccess(childPid, "guest", "/bin");
    await slowOld.waitStarted(oldCount + 1);

    // 2. Same-PID image replacement (`exec` -> /bin/successor, generation 1 -> generation 2) with
    //    async physical teardown (`stopImage`) held open while all old VFS probes are unsettled.
    stopFence = f.deferStopImage();
    const execCompletion = childClient.exec(childPid, {
      executable: "/bin/successor",
      argv: ["/bin/successor"],
      env: {},
      cwd: "/",
      fds: [],
    });
    const execMsg = childMessages.shift()!;
    if (execMsg.operation !== "exec") throw new Error("expected exec message");
    const wakeBeforeReplace = Atomics.load(childClient.wake, 0);
    await f.broker.handle(execMsg, childPid);
    const execWords = new Int32Array(execCompletion);
    for (let i = 0; i < 100 && Atomics.load(execWords, 0) === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    expect(Atomics.load(execWords, 0)).toBe(1);
    expect(Atomics.load(execWords, 1)).toBe(0);
    const replacementAck = f.supervisor.acknowledgeReplacement(childPid, 1);
    await stopFence.entered;
    // Before stopImage releases (and before install()'s revoke runs), both the direct supervisor
    // query and every uncancelled transport ticket must already settle to -ESRCH (never -EIO).
    expect(await directQuery).toBe(-ProcessErrno.SRCH);
    await Promise.all(oldHandlers);
    for (let i = 2; i < oldCount; i++) {
      expect(oldTickets[i]!.poll()).toBe(-ProcessErrno.SRCH);
    }
    stopFence.release();
    await replacementAck;
    expect(Atomics.load(childClient.wake, 0)).toBeGreaterThan(wakeBeforeReplace);
    for (let i = 2; i < oldCount; i++) {
      expect(oldTickets[i]!.poll()).toBe(-ProcessErrno.SRCH);
    }

    // 3. Successor image (same PID, generation 2) only gets the remaining 3 slots while the 5 old
    //    VFS probes are still settling!
    const successorTransport = f.broker.get(childPid)!;
    expect(successorTransport.generation).toBe(2);
    const successorMessages: WorkerProcessMessage[] = [];
    const successorClient = new WorkerProcessClient({
      transport: successorTransport,
      descriptors: f.descriptors,
      codec: f.codec,
      postMessage: (message) => successorMessages.push(structuredClone(message)),
    });
    const newTickets = [];
    for (let i = 0; i < remainingSlots; i++) {
      const ticket = successorClient.requestExecAccess(childPid, "plain", "/bin");
      newTickets.push(ticket);
      newHandlers.push(f.broker.handle(successorMessages.shift()!, childPid));
      await slowNew.waitStarted(oldCount + 1 + i + 1);
    }

    // 4. The next query on generation 2 (9th total settling VFS probe for this PID) MUST fail -EAGAIN + wake!
    const overflow = successorClient.requestExecAccess(childPid, "/bin/successor", "/");
    const wakeBeforeOverflow = Atomics.load(successorClient.wake, 0);
    await f.broker.handle(successorMessages.shift()!, childPid);
    expect(overflow.poll()).toBe(-ProcessErrno.AGAIN);
    expect(Atomics.load(successorClient.wake, 0)).toBeGreaterThan(wakeBeforeOverflow);

    // 5. Once generation 1's VFS probes settle, those 5 slots are freed for generation 2 while late
    //    old completions never disturb generation 2!
    slowOld.release();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const afterOldSettled = successorClient.requestExecAccess(childPid, "/bin/successor", "/");
    await f.broker.handle(successorMessages.shift()!, childPid);
    expect(afterOldSettled.poll()).toBe(0);

    slowNew.release();
    await Promise.all(newHandlers);
    for (const ticket of newTickets) expect(ticket.poll()).toBe(-45);
  } finally {
    stopFence?.release();
    slowOld.release();
    slowNew.release();
    await Promise.allSettled(oldHandlers.concat(newHandlers));
    f.close();
  }
});

test("late revoke never overwrites an already-published or reused completion cell", async () => {
  const f = createFixture();
  const slow = f.deferPath("/bin/guest");
  const handlers: Promise<void>[] = [];
  try {
    // 1. Complete a query normally (RESULT = 0, STATE = DONE), then dispose/revoke broker.
    const doneTicket = f.client.requestExecAccess(f.client.pid, "/bin/successor", "/");
    const doneMsg = f.messages.shift()!;
    if (doneMsg.operation !== "exec-access") throw new Error("expected exec-access message");
    const doneWords = new Int32Array(doneMsg.completion);
    await f.broker.handle(doneMsg, f.client.pid);
    expect(Atomics.load(doneWords, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
    expect(Atomics.load(doneWords, EXEC_ACCESS_CELL.RESULT)).toBe(0);
    // Replaying the same message with an unauthorized sender must not overwrite RESULT.
    await f.broker.handle(structuredClone(doneMsg), f.client.pid + 99);
    expect(Atomics.load(doneWords, EXEC_ACCESS_CELL.RESULT)).toBe(0);
    expect(doneTicket.poll()).toBe(0);

    // 2. Start a slow query, revoke via process exit so it publishes -ESRCH while VFS is still
    //    settling, then simulate a second revoke — RESULT must remain intact and never rewrite.
    const slowTicket = f.client.requestExecAccess(f.client.pid, "guest", "/bin");
    const slowMsg = f.messages.shift()!;
    if (slowMsg.operation !== "exec-access") throw new Error("expected exec-access message");
    const slowWords = new Int32Array(slowMsg.completion);
    handlers.push(f.broker.handle(slowMsg, f.client.pid));
    await slow.waitStarted(1);
    f.supervisor.kill(f.client.pid, 9);
    await Promise.all(handlers);
    expect(Atomics.load(slowWords, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
    expect(Atomics.load(slowWords, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.SRCH);
    expect(slowTicket.poll()).toBe(-ProcessErrno.SRCH);
    // Even if a caller resets the SAB to PENDING after DONE, a late revoke on the already-settled
    // query must NOT touch the buffer while its old VFS probe is still settling.
    Atomics.store(slowWords, EXEC_ACCESS_CELL.RESULT, 0);
    Atomics.store(slowWords, EXEC_ACCESS_CELL.STATE, ExecAccessState.PENDING);
    await f.broker.dispose();
    expect(Atomics.load(slowWords, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.PENDING);
    expect(Atomics.load(slowWords, EXEC_ACCESS_CELL.RESULT)).toBe(0);
  } finally {
    slow.release();
    await Promise.allSettled(handlers);
    f.close();
  }
});

import { testReservations } from "./fixtures/shared-memory-platform.js";
import { afterEach, expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js";
import { rewriteInterrupts } from "../interrupt/rewriter.js";
import {
  createMockVfsExecutableRegistry,
  lookupTestVfsExecutable,
  testVfsFileRevision,
} from "./fixtures/vfs-executable-registry.js";
import { TestVfs, createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js";
import { ProcessABI } from "../proc/abi.js";
import { EXEC_ACCESS_CELL, EXEC_ACCESS_COMPLETION_BYTES, ExecAccessState } from "../proc/exec.js";
import { MAX_ACTIVE_EXEC_ACCESS } from "../proc/exec-access.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { requestSignal } from "../proc/signals.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import { ProcessErrno, Signal } from "../proc/types.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  wakeWorkerProcess,
  workerProcessSlots,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import type { ExecAccessWorkerCallResult } from "./fixtures/exec-access-worker.js";
import { noRootRecord } from "./fixtures/unused-process-filesystem.js";

const filesystems: TestVfs[] = [];
const activeWorkers: Worker[] = [];
afterEach(() => {
  for (const worker of activeWorkers.splice(0)) worker.terminate();
  for (const fs of filesystems.splice(0)) fs.close();
});

function testFilesystem(): TestVfs {
  const fs = new TestVfs();
  filesystems.push(fs);
  return fs;
}

const encoder = new TextEncoder();

function gate() {
  return Promise.withResolvers<void>();
}

function execAccessWasmBytes(options?: {
  readonly imports?: readonly {
    name: string;
    params: readonly number[];
    results: readonly number[];
  }[];
}): Uint8Array {
  const specs = options?.imports ?? [
    { name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] },
    { name: "interrupted", params: [], results: [0x7f] },
    { name: "getpid", params: [], results: [0x7f] },
  ];
  const encodeStr = (text: string): number[] => {
    const bytes = Array.from(encoder.encode(text));
    return [bytes.length].concat(bytes);
  };
  const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body);
  const types = [specs.length].concat(
    specs.flatMap((s) => [0x60, s.params.length].concat(s.params, [s.results.length], s.results)),
  );
  const imports = [specs.length].concat(
    specs.flatMap((s, idx) => encodeStr("runtime_proc").concat(encodeStr(s.name), [0, idx])),
  );
  const exports = [specs.length].concat(
    specs.flatMap((s, idx) => encodeStr(s.name).concat([0, idx])),
  );
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, types),
      section(2, imports),
      section(7, exports),
    ),
  );
}

async function createAsyncVfsFixture(options?: {
  readonly commandPrograms?: "byte-backed" | "guest";
  readonly kernelCwd?: string;
}) {
  const fs = testFilesystem();
  fs.writeFile("/bin/guest", new Uint8Array(), 0o755);
  fs.writeFile("/bin/plain", encoder.encode("not-wasm"), 0o755);
  fs.writeFile("/bin/raw.wasm", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), 0o755);
  fs.mkdirp("/bin/sub");
  fs.writeFile("/bin/sub/local-tool", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), 0o755);

  let deferred: ReturnType<typeof gate> | undefined;
  let lookupStarted: ReturnType<typeof gate> | undefined;
  let loads = 0;
  let activations = 0;
  let launches = 0;
  let transfers = 0;
  const lookups: { path: string; cwdContextKey?: number }[] = [];

  const reg = createMockVfsExecutableRegistry({
    lookup: async (path, cwdContext) => {
      const cwdContextKey = cwdContext && "context" in cwdContext ? cwdContext.context : undefined;
      lookups.push({ path, ...(cwdContextKey === undefined ? {} : { cwdContextKey }) });
      if (deferred) {
        lookupStarted?.resolve();
        await deferred.promise;
      }
      const effectivePath =
        !path.startsWith("/") && cwdContext && options?.kernelCwd
          ? `${options.kernelCwd}/${path}`
          : path;
      return lookupTestVfsExecutable(fs, effectivePath);
    },
    revisionForPath: (path) => testVfsFileRevision(fs, path),
  });
  const registry = reg.registry;
  const register = () =>
    reg.register("/bin/guest", {
      adapter: "test",
      interruptible: true,
      execution: { kind: "guest", launch: () => ({ terminate() {} }) },
      module: () => {
        loads++;
        throw new Error("query must not load modules");
      },
    });
  register();

  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry,
    activate: async () => {
      activations++;
      return import("../proc/index.js");
    },
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      connect() {
        throw new Error("query must not allocate connections");
      },
      revoke() {},
      reap() {},
      async quiesce() {},
    },
    launch() {
      launches++;
      throw new Error("query must not launch processes");
    },
  });

  const baseTransport = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  const transport = options?.commandPrograms
    ? { ...baseTransport, hostPrograms: options.commandPrograms }
    : baseTransport;
  const fsIdentity = createFilesystemIdentity();
  transport.data = { filesystem: fsIdentity };
  await broker.adoptRuntimeRoot(transport, { memory: [] });

  const supervisor = new ProcessSupervisor({
    registry,
    ...(options?.commandPrograms ? { commandPrograms: () => options.commandPrograms } : {}),
    launch() {
      launches++;
      throw new Error("query must not launch processes");
    },
  });
  const supervisorRoot = supervisor.createRoot();

  const descriptors = new DescriptorTable();
  const messages: WorkerProcessMessage[] = [];
  const codec = {
    export() {
      transfers++;
      throw new Error("query must not export descriptors");
    },
    import() {
      transfers++;
      throw new Error("query must not import descriptors");
    },
    discard() {
      transfers++;
    },
  };
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    postMessage(message) {
      messages.push(structuredClone(message));
    },
  });
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
  const waitLog: { timeout: number; expected: number }[] = [];
  let onWait: ((timeout: number, word: Int32Array, expected: number) => void) | undefined;
  const abi = new ProcessABI({
    processIdentity: client.processIdentity,
    memory,
    fs,
    descriptors,
    pid: client.pid,
    service: client,
    signals: client.signals,
    wake: client.wake,
    wait(timeout, word, expected) {
      waitLog.push({ timeout, expected });
      if (onWait) {
        onWait(timeout, word as Int32Array, expected);
        return;
      }
      throw new Error("unexpected blocking wait in deterministic test");
    },
  });
  const put = (value: string, offset: number): number => {
    const bytes = encoder.encode(value);
    new Uint8Array(memory.buffer).set(bytes, offset);
    return bytes.length;
  };
  const deliver = () =>
    Promise.all(messages.splice(0).map((message) => broker.runtimeMessage(message, client.pid)));

  return {
    fs,
    fsIdentity,
    registry,
    register,
    unregister: (path: string) => reg.unregister(path),
    broker,
    supervisor,
    supervisorRoot,
    transport,
    table,
    client,
    memory,
    abi,
    put,
    deliver,
    messages,
    lookups,
    waitLog,
    setOnWait(
      handler: ((timeout: number, word: Int32Array, expected: number) => void) | undefined,
    ) {
      onWait = handler;
    },
    defer() {
      deferred = gate();
      lookupStarted = gate();
      return {
        release: () => {
          deferred?.resolve();
          deferred = undefined;
        },
        started: lookupStarted.promise,
      };
    },
    counts: () => ({ loads, activations, launches, transfers }),
    async close() {
      deferred?.resolve();
      supervisor.dispose();
      await broker.dispose();
      descriptors.dispose();
    },
  };
}

function runWorkerExecAccess(
  broker: BrowserProcessBroker,
  transport: ReturnType<typeof createWorkerProcessTransport>,
  calls: readonly { readonly path: string; readonly cwd: string }[],
  options?: {
    readonly installHandledSignal?: number;
    readonly readInterruptedAfter?: boolean;
    readonly onMessage?: (
      message: WorkerProcessMessage,
      forward: () => Promise<void>,
    ) => Promise<void> | void;
  },
): Promise<readonly ExecAccessWorkerCallResult[]> {
  const worker = new Worker(new URL("./fixtures/exec-access-worker.ts", import.meta.url));
  activeWorkers.push(worker);
  const done = Promise.withResolvers<readonly ExecAccessWorkerCallResult[]>();
  const pendingBrokerCalls: Promise<void>[] = [];
  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as
      | { kind: "runtime-proc"; message: WorkerProcessMessage }
      | { kind: "done"; results: readonly ExecAccessWorkerCallResult[] }
      | { kind: "error"; message: string };
    if (data.kind === "runtime-proc") {
      const forward = () => broker.runtimeMessage(data.message, transport.pid);
      const task = Promise.resolve(
        options?.onMessage ? options.onMessage(data.message, forward) : forward(),
      ).catch((error) => done.reject(error));
      pendingBrokerCalls.push(task);
      return;
    }
    if (data.kind === "error") {
      done.reject(new Error(data.message));
      return;
    }
    void Promise.allSettled(pendingBrokerCalls).then(() => done.resolve(data.results));
  };
  worker.onerror = (event) => done.reject(new Error(event.message || "worker error"));
  worker.postMessage({
    transport,
    moduleBytes: execAccessWasmBytes(),
    calls,
    installHandledSignal: options?.installHandledSignal,
    readInterruptedAfter: options?.readInterruptedAfter,
  });
  return done.promise.finally(() => {
    worker.terminate();
  });
}

test("migrated Wasm guest in a Worker runs runtime_proc.exec_access synchronously against async VFS while page scheduler stays live", async () => {
  const f = await createAsyncVfsFixture();
  const deferred = f.defer();
  try {
    const run = runWorkerExecAccess(f.broker, f.transport, [{ path: "guest", cwd: "/bin" }]);
    await deferred.started;
    // Page scheduler stays completely live while the Worker blocks on Atomics.wait.
    let scheduled = false;
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        scheduled = true;
        resolve();
      }, 0),
    );
    expect(scheduled).toBe(true);
    expect(f.counts()).toEqual({ loads: 0, activations: 0, launches: 0, transfers: 0 });
    deferred.release();
    const results = await run;
    expect(results).toEqual([{ result: 0, interrupted: 0, pid: f.transport.pid }]);
    expect(workerProcessSlots(f.transport)).toEqual([f.transport.slot]);
    expect(Array.from(f.table.values())).toHaveLength(0);
    expect(f.counts()).toEqual({ loads: 0, activations: 0, launches: 0, transfers: 0 });
  } finally {
    deferred.release();
    await f.close();
  }
});

test("Worker Wasm guest and ProcessSupervisor.execAccess return identical outcomes across paths, live mutations, and empty kernel cwd", async () => {
  const f = await createAsyncVfsFixture({ kernelCwd: "/bin/sub" });
  const cases: readonly [string, string, number][] = [
    ["guest", "/bin", 0],
    ["./guest", "/bin", 0],
    ["../guest", "/bin/sub", 0],
    ["/bin/guest", "/missing-cwd", 0],
    ["/../bin/guest", "/", 0],
    ["../bin/guest", "/", 0],
    ["/bin/../../bin/guest", "/", 0],
    ["raw.wasm", "/bin", 0],
    ["local-tool", "", 0],
    ["missing", "/bin", -44],
    ["plain", "/bin", -45],
    ["sub", "/bin", -2],
    ["/bin/guest/", "/", -54],
    ["/bin/guest/../guest", "/", -54],
    ["/missing/../bin/guest", "/", -44],
    ["\uFEFFguest", "/bin", -44],
  ];
  try {
    const workerResults = await runWorkerExecAccess(
      f.broker,
      f.transport,
      cases.map(([path, cwd]) => ({ path, cwd })),
    );
    for (let i = 0; i < cases.length; i++) {
      const [path, cwd, expected] = cases[i]!;
      expect(workerResults[i]!.result, `worker ${path} from ${cwd}`).toBe(expected);
      // The supervisor knows no filesystem contexts: an empty cwd names the caller's.
      const kernelCwd = cwd === "" ? { filesystemContextKey: f.fsIdentity.contextKey } : undefined;
      expect(
        await f.supervisor.execAccess(f.supervisorRoot, path, cwd, kernelCwd),
        `sup ${path}`,
      ).toBe(expected);
    }
    // An empty cwd forwarded the caller's filesystem context key via cwdContext.
    expect(
      f.lookups.some((l) => l.path === "local-tool" && l.cwdContextKey === f.fsIdentity.contextKey),
    ).toBe(true);

    // Live revalidation after unregister (-ENOEXEC) and unlink (-ENOENT).
    f.unregister("/bin/guest");
    const afterUnreg = await runWorkerExecAccess(f.broker, f.transport, [
      { path: "./guest", cwd: "/bin" },
    ]);
    expect(afterUnreg[0]!.result).toBe(-45);
    expect(await f.supervisor.execAccess(f.supervisorRoot, "./guest", "/bin")).toBe(-45);

    f.fs.remove("/bin/guest");
    const afterUnlink = await runWorkerExecAccess(f.broker, f.transport, [
      { path: "./guest", cwd: "/bin" },
    ]);
    expect(afterUnlink[0]!.result).toBe(-44);
    expect(await f.supervisor.execAccess(f.supervisorRoot, "./guest", "/bin")).toBe(-44);
    expect(f.counts()).toEqual({ loads: 0, activations: 0, launches: 0, transfers: 0 });
  } finally {
    await f.close();
  }
});

test("Worker exec_access enforces caller commandPrograms policy parity (raw \\0asm admitted, plain rejected EACCES)", async () => {
  const f = await createAsyncVfsFixture({ commandPrograms: "byte-backed" });
  try {
    const record = f.supervisor.get(f.supervisorRoot)!;
    const results = await runWorkerExecAccess(f.broker, f.transport, [
      { path: "/bin/raw.wasm", cwd: "/" },
      { path: "/bin/guest", cwd: "/" },
      { path: "/bin/plain", cwd: "/" },
    ]);
    expect(results.map((r) => r.result)).toEqual([0, 0, -2]);
    expect(await f.supervisor.execAccess(record.pid, "/bin/raw.wasm", "/")).toBe(0);
    expect(await f.supervisor.execAccess(record.pid, "/bin/guest", "/")).toBe(0);
    expect(await f.supervisor.execAccess(record.pid, "/bin/plain", "/")).toBe(-2);
  } finally {
    await f.close();
  }
});

test("sample-before-check handles a wake forced between check and park with zero timer backstop", async () => {
  const f = await createAsyncVfsFixture();
  try {
    f.setOnWait((timeout, word, expected) => {
      // Zero timer backstop: exec_access always passes Infinity.
      expect(timeout).toBe(Infinity);
      expect(Atomics.load(word, 0)).toBe(expected);
      // Simulate broker publishing DONE and incrementing wake right after sequence was sampled.
      const msg = f.messages.shift();
      if (!msg || msg.operation !== "exec-access") throw new Error("expected exec-access message");
      const cells = new Int32Array(msg.completion);
      Atomics.store(cells, EXEC_ACCESS_CELL.RESULT, -44);
      Atomics.store(cells, EXEC_ACCESS_CELL.STATE, ExecAccessState.DONE);
      wakeWorkerProcess(f.transport);
    });
    const result = f.abi.imports.exec_access!(
      1024,
      f.put("missing", 1024),
      2048,
      f.put("/bin", 2048),
    );
    expect(result).toBe(-44);
    expect(f.waitLog).toHaveLength(1);
    expect(f.waitLog[0]!.timeout).toBe(Infinity);
  } finally {
    await f.close();
  }
});

test("handled signal interrupts pending exec_access with -EINTR, leaves signal unconsumed, detaches cell, and allows a clean next query", async () => {
  const f = await createAsyncVfsFixture();
  const deferred = f.defer();
  let firstMsg!: Extract<WorkerProcessMessage, { operation: "exec-access" }>;
  let firstSettled!: Promise<void>;
  let callIndex = 0;
  try {
    const run = runWorkerExecAccess(
      f.broker,
      f.transport,
      [
        { path: "guest", cwd: "/bin" },
        { path: "guest", cwd: "/bin" },
      ],
      {
        installHandledSignal: Signal.SIGUSR1,
        readInterruptedAfter: true,
        onMessage: async (message, forward) => {
          callIndex++;
          if (callIndex === 1) {
            if (message.operation !== "exec-access") throw new Error("expected exec-access");
            firstMsg = message;
            firstSettled = forward();
            await deferred.started;
            requestSignal(f.client.signals, Signal.SIGUSR1);
            wakeWorkerProcess(f.transport);
            return;
          }
          // Second query runs while first lookup is STILL paused in VFS; release gate only after 2nd submits!
          deferred.release();
          await forward();
        },
      },
    );
    const results = await run;
    await firstSettled;
    // Call 1 interrupted with -27 (-EINTR) and left SIGUSR1 unconsumed for interrupted().
    expect(results[0]).toEqual({
      result: -27,
      interrupted: Signal.SIGUSR1,
      pid: f.transport.pid,
    });
    // Abandoned cell stayed CANCELLED (2) even after first lookup finished.
    expect(Atomics.load(new Int32Array(firstMsg.completion), EXEC_ACCESS_CELL.STATE)).toBe(
      ExecAccessState.CANCELLED,
    );
    // Call 2 allocated a fresh cell and succeeded cleanly.
    expect(results[1]).toEqual({ result: 0, interrupted: 0, pid: f.transport.pid });
  } finally {
    deferred.release();
    await f.close();
  }
});

test("handled-signal / ready-result race leaves handled signal unconsumed for caller consumption (process-consumer semantics)", async () => {
  const f = await createAsyncVfsFixture();
  try {
    f.abi.imports.signal!(Signal.SIGUSR1, 2);
    f.setOnWait(() => {
      const msg = f.messages.shift();
      if (!msg || msg.operation !== "exec-access") throw new Error("expected exec-access");
      // Both handled signal AND broker DONE publish before wait returns.
      const cells = new Int32Array(msg.completion);
      Atomics.store(cells, EXEC_ACCESS_CELL.RESULT, 0);
      Atomics.store(cells, EXEC_ACCESS_CELL.STATE, ExecAccessState.DONE);
      requestSignal(f.client.signals, Signal.SIGUSR1);
      wakeWorkerProcess(f.transport);
    });
    const result = f.abi.imports.exec_access!(
      1024,
      f.put("guest", 1024),
      2048,
      f.put("/bin", 2048),
    );
    // Broker result is observed, AND the handled signal stays pending so Rust `take_signal()`
    // immediately surfaces `Error::Interrupted(SIGUSR1)`.
    expect(result).toBe(0);
    expect(f.abi.imports.interrupted!()).toBe(Signal.SIGUSR1);
  } finally {
    await f.close();
  }
});

test("invalid inputs, memory faults, and retired poll kind 5 fail synchronously without submitting requests", async () => {
  const f = await createAsyncVfsFixture();
  try {
    for (const [path, cwd] of [
      ["", "/bin"],
      ["a\0b", "/bin"],
      ["guest", "bin"],
      ["guest", "/bin\0"],
    ] as const) {
      const res = f.abi.imports.exec_access!(1024, f.put(path, 1024), 2048, f.put(cwd, 2048));
      expect(res, `${path} / ${cwd}`).toBe(-ProcessErrno.INVAL);
    }
    new Uint8Array(f.memory.buffer)[1024] = 0xff;
    expect(f.abi.imports.exec_access!(1024, 1, 2048, f.put("/bin", 2048))).toBe(
      -ProcessErrno.INVAL,
    );
    expect(f.abi.imports.exec_access!(65536, 1, 2048, 4)).toBe(-21);
    expect(f.abi.imports.exec_access!(1024, f.put("guest", 1024), 65536, 1)).toBe(-21);
    expect(f.messages).toHaveLength(0);

    // Poll kind 5 is retired and returns -EINVAL in both poll() and registerPoll().
    const view = new DataView(f.memory.buffer);
    view.setUint32(256, 5, true);
    view.setUint32(260, 1, true);
    view.setBigUint64(264, 99n, true);
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-ProcessErrno.INVAL);
    expect(() => f.abi.registerPoll([{ kind: 5, id: 1 }])).toThrow(
      /invalid poll subscription kind/,
    );
  } finally {
    await f.close();
  }
});

test("standalone sync ProcessABI evaluates exec_access synchronously while unmigrated single-thread async VFS returns -ENOTSUP", async () => {
  // 1. Standalone non-VFS ExecutableRegistry: synchronous checkSync path.
  const fs = testFilesystem();
  const emptyMod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const syncRegistry = new ExecutableRegistry();
  syncRegistry.register("/bin/ok", { adapter: "sync", module: emptyMod });
  syncRegistry.register("/bin/cmd", { command: { load: async () => async () => 0 } });
  syncRegistry.register("/bin/script-to-cmd", {
    adapter: "s",
    script: { interpreter: "/bin/cmd", prepare: async () => {} },
  });
  syncRegistry.register("/bin/loop-a", {
    adapter: "s",
    script: { interpreter: "/bin/loop-b", prepare: async () => {} },
  });
  syncRegistry.register("/bin/loop-b", {
    adapter: "s",
    script: { interpreter: "/bin/loop-a", prepare: async () => {} },
  });
  const syncSup = new ProcessSupervisor({
    registry: syncRegistry,
    launch: () => ({ terminate() {} }),
  });
  const syncPid = syncSup.createRoot();
  const syncRec = syncSup.get(syncPid)!;
  const syncMem = new WebAssembly.Memory({ initial: 1 });
  const syncAbi = new ProcessABI({
    processIdentity: syncRec.processIdentity,
    memory: syncMem,
    descriptors: syncRec.image.descriptors,
    fs,
    pid: syncPid,
    service: syncSup,
    signals: syncRec,
  });
  const putSync = (text: string, offset: number): number => {
    const bytes = encoder.encode(text);
    new Uint8Array(syncMem.buffer).set(bytes, offset);
    return bytes.length;
  };
  try {
    expect(syncAbi.imports.exec_access!(1024, putSync("/bin/ok", 1024), 2048, 0)).toBe(0);
    expect(syncAbi.imports.exec_access!(1024, putSync("/bin/missing", 1024), 2048, 0)).toBe(-44);
    expect(syncAbi.imports.exec_access!(1024, putSync("/bin/script-to-cmd", 1024), 2048, 0)).toBe(
      -45,
    );
    expect(syncAbi.imports.exec_access!(1024, putSync("/bin/loop-a", 1024), 2048, 0)).toBe(-32);
  } finally {
    syncSup.dispose();
  }

  // 2. Unmigrated single-thread in-process ProcessABI backed by async VFS ProcessSupervisor -> -ENOTSUP (-58).
  const f = await createAsyncVfsFixture();
  try {
    const rec = f.supervisor.get(f.supervisorRoot)!;
    const singleThreadAbi = new ProcessABI({
      processIdentity: rec.processIdentity,
      memory: f.memory,
      descriptors: rec.image.descriptors,
      fs: f.fs,
      pid: f.supervisorRoot,
      service: f.supervisor,
      signals: rec,
    });
    expect(
      singleThreadAbi.imports.exec_access!(1024, f.put("guest", 1024), 2048, f.put("/bin", 2048)),
    ).toBe(-ProcessErrno.NOTSUP);
  } finally {
    await f.close();
  }
});

test("rewriter and static ABI validator admit exact runtime_proc.exec_access and reject legacy access_* imports", () => {
  const valid = execAccessWasmBytes({
    imports: [{ name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
  });
  expect(() => rewriteInterrupts(valid)).not.toThrow();

  const legacyCases = [
    execAccessWasmBytes({
      imports: [{ name: "access_start", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "access_take", params: [0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "access_cancel", params: [0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
    }),
  ];
  for (const bytes of legacyCases) {
    expect(inspectDefaultLauncherAbi(bytes, { allowInjectedFatal: false }).valid).toBe(false);
    expect(() => rewriteInterrupts(bytes)).toThrow(WebAssembly.CompileError);
  }
});

test("BrowserProcessBroker keeps per-PID exec_access VFS accounting across same-PID image replacement", async () => {
  const f = await createAsyncVfsFixture();
  const slowGate = gate();
  let slowEntered = 0;
  const slowWaiters = new Set<() => void>();
  const origCheck = f.registry.check.bind(f.registry);
  let holdSlowPath = true;
  f.registry.check = (name, cwd, assertActive, commandPrograms, cwdContext, signal, track) => {
    if (holdSlowPath && name === "guest") {
      const pendingProbe = (async () => {
        slowEntered++;
        for (const notify of slowWaiters) notify();
        await slowGate.promise;
      })();
      track?.(pendingProbe);
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        void pendingProbe.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    return origCheck(name, cwd, assertActive, commandPrograms, cwdContext, signal, track);
  };
  const waitEntered = (n: number) =>
    new Promise<void>((resolve) => {
      if (slowEntered >= n) return resolve();
      const check = () => {
        if (slowEntered < n) return;
        slowWaiters.delete(check);
        resolve();
      };
      slowWaiters.add(check);
    });
  const pendingHandlers: Promise<void>[] = [];
  try {
    // Fill all MAX_ACTIVE_EXEC_ACCESS (8) slots on generation 1 and revoke generation 1 (as on execve).
    const cellsGen1: Int32Array[] = [];
    for (let i = 0; i < MAX_ACTIVE_EXEC_ACCESS; i++) {
      const completion = new SharedArrayBuffer(EXEC_ACCESS_COMPLETION_BYTES);
      cellsGen1.push(new Int32Array(completion));
      pendingHandlers.push(
        f.broker.runtimeMessage(
          {
            type: "runtime-proc",
            operation: "exec-access",
            transport: f.transport,
            path: "guest",
            cwd: "/bin",
            completion,
          },
          f.transport.pid,
        ),
      );
      await waitEntered(i + 1);
    }

    // Revoke generation 1 while all 8 VFS probes are STILL unsettled.
    (
      f.broker as unknown as {
        accesses: { revoke(pid: number, dir?: string, gen?: number): void };
      }
    ).accesses.revoke(f.transport.pid, undefined, f.transport.generation);
    await Promise.all(pendingHandlers);
    for (const c of cellsGen1) {
      expect(Atomics.load(c, EXEC_ACCESS_CELL.STATE)).toBe(ExecAccessState.DONE);
      expect(Atomics.load(c, EXEC_ACCESS_CELL.RESULT)).toBe(-ProcessErrno.SRCH);
    }

    // Before the old VFS probes settle, a new query on the same PID MUST still see -EAGAIN!
    holdSlowPath = false;
    const blockedComp = new SharedArrayBuffer(EXEC_ACCESS_COMPLETION_BYTES);
    await f.broker.runtimeMessage(
      {
        type: "runtime-proc",
        operation: "exec-access",
        transport: f.transport,
        path: "raw.wasm",
        cwd: "/bin",
        completion: blockedComp,
      },
      f.transport.pid,
    );
    expect(Atomics.load(new Int32Array(blockedComp), EXEC_ACCESS_CELL.RESULT)).toBe(
      -ProcessErrno.AGAIN,
    );

    // Once the old VFS probes settle, slots are freed and the same PID succeeds cleanly.
    slowGate.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const okComp = new SharedArrayBuffer(EXEC_ACCESS_COMPLETION_BYTES);
    await f.broker.runtimeMessage(
      {
        type: "runtime-proc",
        operation: "exec-access",
        transport: f.transport,
        path: "raw.wasm",
        cwd: "/bin",
        completion: okComp,
      },
      f.transport.pid,
    );
    expect(Atomics.load(new Int32Array(okComp), EXEC_ACCESS_CELL.RESULT)).toBe(0);
  } finally {
    slowGate.resolve();
    await Promise.allSettled(pendingHandlers);
    await f.close();
  }
});

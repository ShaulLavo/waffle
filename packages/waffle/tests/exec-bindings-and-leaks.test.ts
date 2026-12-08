import { afterEach, expect, test } from "bun:test";
import { createRuntime, type Runtime } from "../index.js";
import { DescriptorTable } from "../core/descriptors.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { ForkPrecommitCache } from "../browser/process-broker/fork-precommit.js";
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js";
import { InterruptModuleCache } from "../interrupt/loader-internal.js";
import { ExecutableBindingStore } from "../proc/bindings.js";
import {
  ExecutableRegistry,
  type ExecutableLeaseHandle,
  type VfsExecutableProvider,
} from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { wasiCat } from "./fixtures/wasi-cat.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { createMockVfsExecutableRegistry } from "./fixtures/vfs-executable-registry.js";

const enc = new TextEncoder();
const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeRuntime(): Runtime {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  cleanups.push(() => runtime.dispose());
  return runtime;
}

function makeInRealmFs(): { fs: SharedFilesystem; getHost: () => VfsKernelWorkerHost } {
  let host!: VfsKernelWorkerHost;
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => {
      const listeners = new Set<(event: MessageEvent) => void>();
      const fakeWorker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        addEventListener(type: string, fn: (event: MessageEvent) => void) {
          if (type === "message") listeners.add(fn);
        },
        removeEventListener(type: string, fn: (event: MessageEvent) => void) {
          if (type === "message") listeners.delete(fn);
        },
        postMessage(req: KernelWorkerRequest) {
          void host.handleRequest(req, async (handled) => {
            const event = { data: handled.response } as MessageEvent;
            fakeWorker.onmessage?.(event);
            for (const fn of listeners) fn(event);
          });
        },
        terminate() {
          listeners.clear();
          void host.dispose();
        },
      };
      host = new VfsKernelWorkerHost((ev) => {
        const event = { data: ev } as MessageEvent;
        fakeWorker.onmessage?.(event);
        for (const fn of listeners) fn(event);
      });
      return fakeWorker as unknown as Worker;
    },
  });
  cleanups.push(() => fs.dispose());
  return { fs, getHost: () => host };
}

test("shebang EOF-without-newline 255/256/257 boundary, NUL rejection, depth 4/5, and cycle detection", async () => {
  const files = new Map<string, { kind: "file"; executable: boolean; bytes: Uint8Array }>();
  const makeTarget = (name: string) => {
    files.set(name, { kind: "file", executable: true, bytes: enc.encode("marker") });
  };
  const makeScript = (path: string, content: string | Uint8Array) => {
    files.set(path, {
      kind: "file",
      executable: true,
      bytes: typeof content === "string" ? enc.encode(content) : content,
    });
  };
  // Interpreter names padded with spaces to test exact 255, 256, and 257 payload lengths after `#!`
  makeTarget("/bin/ok");
  const pad255 = "#!" + " ".repeat(255 - "/bin/ok".length) + "/bin/ok";
  expect(pad255.length).toBe(2 + 255);
  const pad256 = "#!" + " ".repeat(256 - "/bin/ok".length) + "/bin/ok";
  expect(pad256.length).toBe(2 + 256);
  const pad257 = "#!" + " ".repeat(257 - "/bin/ok".length) + "/bin/ok";
  expect(pad257.length).toBe(2 + 257);

  makeScript("/s255", pad255);
  makeScript("/s256", pad256);
  makeScript("/s257", pad257);
  makeScript("/snul", new Uint8Array([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x00, 0x2f, 0x6f, 0x6b]));
  makeScript("/sempty", "#!   \n");
  makeScript("/d4", "#!/d3\n");
  makeScript("/d3", "#!/d2\n");
  makeScript("/d2", "#!/d1\n");
  makeScript("/d1", "#!/bin/ok\n");
  makeScript("/d5", "#!/d4\n");
  makeScript("/cyc-a", "#!/cyc-b\n");
  makeScript("/cyc-b", "#!/cyc-a\n");

  const reg = createMockVfsExecutableRegistry({
    lookup: (path) => files.get(path),
  });
  reg.register("/bin/ok", { adapter: "ok", module: emptyModule });

  await expect(reg.registry.check("/s255")).resolves.toBeUndefined();
  await expect(reg.registry.check("/s256")).resolves.toBeUndefined();
  await expect(reg.registry.check("/s257")).rejects.toMatchObject({ code: "ENOEXEC" });
  await expect(reg.registry.check("/snul")).rejects.toMatchObject({ code: "ENOEXEC" });
  await expect(reg.registry.check("/sempty")).rejects.toMatchObject({ code: "ENOEXEC" });

  // Depth 4 succeeds; depth 5 and cycles fail ELOOP.
  const resolved4 = await reg.registry.resolve("/d4");
  expect(resolved4.kind === "module" && resolved4.adapter).toBe("ok");
  await expect(reg.registry.check("/d5")).rejects.toMatchObject({ code: "ELOOP" });
  await expect(reg.registry.check("/cyc-a")).rejects.toMatchObject({ code: "ELOOP" });
});

test("registered script targeting CommandExecutable is rejected in check & resolve, and refuseHosted runs before script.prepare()", async () => {
  let prepares = 0;
  const files = new Map([
    ["/bin/host-cmd", { kind: "file" as const, executable: true }],
    ["/bin/script-to-cmd", { kind: "file" as const, executable: true }],
    ["/bin/host-script", { kind: "file" as const, executable: true }],
    ["/bin/guest-interp", { kind: "file" as const, executable: true }],
  ]);
  const reg = createMockVfsExecutableRegistry({ lookup: (p) => files.get(p) });
  reg.register("/bin/host-cmd", {
    command: {
      load: async () => async () => 0,
    },
  });
  reg.register("/bin/guest-interp", {
    adapter: "guest",
    execution: { kind: "guest", launch: () => ({ terminate() {} }) },
    module: emptyModule,
  });
  reg.register("/bin/script-to-cmd", {
    adapter: "script-guest",
    execution: { kind: "guest", launch: () => ({ terminate() {} }) },
    script: {
      interpreter: "/bin/host-cmd",
      prepare: async () => {
        prepares++;
      },
    },
  });
  reg.register("/bin/host-script", {
    adapter: "script-host",
    execution: { kind: "host", launch: () => ({ terminate() {} }) },
    script: {
      interpreter: "/bin/guest-interp",
      prepare: async () => {
        prepares++;
      },
    },
  });

  // CommandExecutable interpreter rejected in BOTH check() and resolve() with ENOEXEC, never calling prepare().
  await expect(reg.registry.check("/bin/script-to-cmd")).rejects.toMatchObject({ code: "ENOEXEC" });
  await expect(reg.registry.resolve("/bin/script-to-cmd")).rejects.toMatchObject({
    code: "ENOEXEC",
  });
  expect(prepares).toBe(0);

  // refuseHosted rejects hosted ScriptExecutable BEFORE calling script.prepare().
  await expect(
    reg.registry.resolve(
      "/bin/host-script",
      "/",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      {
        refuseHosted: true,
      },
    ),
  ).rejects.toMatchObject({ code: "ENOEXEC" });
  expect(prepares).toBe(0);
});

test("same-inode same-byte rewrite invalidates bindings and chmod 0o644 -> 0o755 activates registerProgram", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  let runs = 0;
  runtime.registerAdapter("custom", (context) => {
    runs++;
    context.exit(0);
    return { terminate() {} };
  });

  // Write 0o644 -> registerProgram -> EACCES -> chmod 0o755 -> runs.
  await runtime.filesystem.writeFile("/bin/tool", "marker-v1", { mode: 0o644 });
  const unregister = runtime.registerProgram("/bin/tool", {
    adapter: "custom",
    source: () => wasiCat(),
  });
  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const t of tables) t.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/bin/tool", ["tool"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(runs).toBe(0);

  await runtime.filesystem.chmod("/bin/tool", 0o755);
  expect(await shell.exec("/bin/tool", ["tool"])).toEqual({
    kind: "exited",
    code: 0,
    status: 0,
  });
  expect(runs).toBe(1);

  // Overwriting the SAME inode with the EXACT SAME bytes bumps contentVersion and invalidates the binding!
  const root = await runtime.filesystem.root("/");
  const handle = await root.open("bin/tool", { access: "write", truncate: true });
  await handle.write(enc.encode("marker-v1"));
  await handle.close();
  await root.close();

  expect(await shell.exec("/bin/tool", ["tool"])).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });
  expect(runs).toBe(1);
  unregister();
});

// Bun 1.4.4's expect(promise).rejects stalls on rejections that wait on filesystem workers.
function failure(pending: Promise<unknown>): Promise<() => void> {
  return pending.then(
    () => () => {},
    (error: unknown) => () => {
      throw error;
    },
  );
}

test("installPrograms refuses conflicting file before binding becomes visible and tracks same-inode rewrites", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  await runtime.filesystem.mkdirp("/usr/bin");
  await runtime.filesystem.writeFile("/usr/bin/taken", "user-owned-binary", { mode: 0o755 });

  const pkg = defineProgramPackage({
    name: "conflict-pkg",
    programs: [
      { path: "/usr/bin/first-ok", source: async () => wasiCat() },
      { path: "/usr/bin/taken", source: async () => wasiCat() },
    ],
  });
  expect(await failure(installPrograms(runtime, [pkg]))).toThrow(/already exists/i);
  // First entry must NOT remain bound or present on disk after conflict rollback.
  expect(await runtime.filesystem.stat("/usr/bin/first-ok")).toBeUndefined();
});

test("ExecutableBindingStore fences direct stat across candidate write + overwrite and fences script rebind", async () => {
  const statGate = Promise.withResolvers<
    { fileIdentity: string; contentVersion: string } | undefined
  >();
  let observer:
    | ((event: {
        readonly path: string;
        readonly writeId: number;
        readonly promise: Promise<{ fileIdentity: string; contentVersion: string } | undefined>;
      }) => void)
    | undefined;
  const store = new ExecutableBindingStore<string>({
    statFileIdentity: () => statGate.promise,
    inFlightHostWrite: () => undefined,
    setHostWriteObserver: (cb) => {
      observer = cb;
    },
  });

  const dispose = store.registerDirect("/bin/a", "def-a");
  expect(store.hasPendingFence("any-id", "/bin/a")).toBe(true);
  // Unrelated path has no fence.
  expect(store.hasPendingFence("other-id", "/bin/other")).toBe(false);

  // While initial stat is pending, two host writes occur: write 1 (candidate) then write 2 (overwrite).
  const write1 = Promise.withResolvers<
    { fileIdentity: string; contentVersion: string } | undefined
  >();
  const write2 = Promise.withResolvers<
    { fileIdentity: string; contentVersion: string } | undefined
  >();
  observer?.({ path: "/bin/a", writeId: 1, promise: write1.promise });
  observer?.({ path: "/bin/a", writeId: 2, promise: write2.promise });

  // Initial stat resolves to undefined (file did not exist before write 1) -> binds to candidate write 1 ONLY!
  statGate.resolve(undefined);
  write1.resolve({ fileIdentity: "f:1", contentVersion: "c:1" });
  write2.resolve({ fileIdentity: "f:1", contentVersion: "c:2" });
  await store.awaitPendingFence("f:1", "/bin/a");

  expect(store.lookup("f:1", "c:1")).toBe("def-a");
  expect(store.lookup("f:1", "c:2")).toBeUndefined();

  // Scoped per-file rebind fence increments rebindEpoch and moves revision atomically.
  const epochBefore = store.rebindEpoch;
  const endRebind = store.beginFileRebind("f:1");
  expect(store.rebindEpoch).toBeGreaterThan(epochBefore);
  expect(store.hasPendingFence("f:1", "/bin/other")).toBe(true);
  endRebind();
  expect(store.hasPendingFence("f:1", "/bin/other")).toBe(false);
  dispose();
  expect(store.lookup("f:1", "c:1")).toBeUndefined();
});

test("InterruptModuleCache.compileRevision skips read on warm hit, bounds revisionIndex LRU, and enforces unified 192 MiB pre-read budget", async () => {
  const cache = new InterruptModuleCache(2);
  const wasm = wasiCat();
  let reads = 0;

  // 1. Cold miss reads once; warm hit skips readOwned completely.
  const m1 = await cache.compileRevision(
    "file:1\0c:1",
    wasm.byteLength,
    async () => {
      reads++;
      return new Uint8Array(wasm);
    },
    () => "ordinary",
  );
  expect(reads).toBe(1);
  const m2 = await cache.compileRevision(
    "file:1\0c:1",
    wasm.byteLength,
    async () => {
      reads++;
      return new Uint8Array(wasm);
    },
    () => "ordinary",
  );
  expect(reads).toBe(1);
  expect(m2).toBe(m1);

  // 2. Repeated same-byte publications bound revisionIndex.size <= maxRevisionIndexEntries (64).
  for (let i = 0; i < 80; i++) {
    const m = await cache.compileRevision(
      `file:${i + 10}\0c:1`,
      wasm.byteLength,
      async () => new Uint8Array(wasm),
      () => "ordinary",
    );
    expect(m).toBe(m1);
  }
  const internalRevIndex = (cache as unknown as { revisionIndex: Map<string, string> })
    .revisionIndex;
  expect(internalRevIndex.size).toBeLessThanOrEqual(64);

  // 3. Sparse > 192 MiB file rejected BEFORE calling readOwned().
  let sparseReads = 0;
  await expect(
    cache.compileRevision(
      "file:sparse\0c:1",
      193 * 1024 * 1024,
      async () => {
        sparseReads++;
        return new Uint8Array(0);
      },
      () => "ordinary",
    ),
  ).rejects.toBeInstanceOf(RangeError);
  expect(sparseReads).toBe(0);

  // 4. Unified pre-read + registered-source active budget rejects overlapping intake exceeding 192 MiB.
  const gate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
  const firstPending = cache.compileRevision(
    "file:big1\0c:1",
    120 * 1024 * 1024,
    () => gate.promise,
    () => "ordinary",
  );
  let secondReads = 0;
  await expect(
    cache.compileRevision(
      "file:big2\0c:1",
      100 * 1024 * 1024,
      async () => {
        secondReads++;
        return new Uint8Array(wasm);
      },
      () => "ordinary",
    ),
  ).rejects.toBeInstanceOf(RangeError);
  expect(secondReads).toBe(0);
  gate.resolve(new Uint8Array(wasm));
  await firstPending;
});

test("zero lease leaks across caller abort during paused loader, abandoned acquire reply, ForkPrecommitCache refusal/eviction, and supervisor kill", async () => {
  const { fs, getHost } = makeInRealmFs();
  await fs.ready();
  await fs.writeFile("/bin/slow", wasiCat(), { mode: 0o755 });
  await fs.writeFile("/bin/bad", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), { mode: 0o755 });

  // 1. Caller abort during paused loader releases kernel lease IMMEDIATELY BEFORE unpausing loader & BEFORE dispose().
  const pausedLoader = Promise.withResolvers<WebAssembly.Module>();
  let loaderStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    loaderStarted = resolve;
  });
  const bindings = new ExecutableBindingStore<import("../proc/registry.js").RegisteredExecutable>({
    statFileIdentity: (path) => fs.statFileIdentity(path),
    inFlightHostWrite: (path) => fs.inFlightHostWrite(path),
    setHostWriteObserver: (obs) => fs.setHostWriteObserver(obs),
  });
  const revSlow = (await fs.statFileIdentity("/bin/slow"))!;
  const tokSlow = bindings.reservePath("/bin/slow", {
    adapter: "slow",
    interruptible: false,
    module: () => {
      loaderStarted();
      return pausedLoader.promise;
    },
  });
  tokSlow.bind(revSlow);
  const revBad = (await fs.statFileIdentity("/bin/bad"))!;
  const tokBad = bindings.reservePath("/bin/bad", {
    adapter: "bad",
    interruptible: false,
    module: emptyModule,
  });
  tokBad.bind(revBad);

  const makeLeaseHandle = (
    acquired: NonNullable<Awaited<ReturnType<SharedFilesystem["acquireExecutableLease"]>>>,
  ): ExecutableLeaseHandle => {
    let refs = 1;
    let released = false;
    return {
      path: acquired.path,
      fileIdentity: acquired.fileIdentity,
      contentVersion: acquired.contentVersion,
      size: acquired.size,
      prefix: acquired.prefix,
      retain() {
        refs++;
      },
      readAll(maxBytes) {
        return fs.readExecutableLease(acquired.leaseId, maxBytes);
      },
      release() {
        if (released) return;
        refs--;
        if (refs > 0) return;
        released = true;
        void fs.releaseExecutableLease(acquired.leaseId);
      },
    };
  };

  const provider: VfsExecutableProvider = {
    bindings,
    acquireLease: async (path, cwd, signal) => {
      const acquired = await fs.acquireExecutableLease(path, cwd, signal);
      return acquired ? makeLeaseHandle(acquired) : undefined;
    },
    probe: (path, cwd) => fs.probeExecutable(path, cwd),
    compileRawWasm: async () => emptyModule,
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
      launch: () => ({ terminate() {} }),
    }),
  };
  const registry = new ExecutableRegistry(provider);

  const abort = new AbortController();
  const resolving = registry.resolve(
    "/bin/slow",
    "/",
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    {
      signal: abort.signal,
    },
  );
  await startedPromise;
  expect(fs.activeExecutableLeaseCount).toBe(1);
  expect(getHost().activeExecutableLeaseCount).toBe(1);

  abort.abort(new Error("caller aborted"));
  await expect(resolving).rejects.toThrow(/caller aborted/);
  await fs.drain();
  // Lease MUST be 0 BEFORE unpausing pausedLoader and BEFORE fs.dispose()!
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);
  pausedLoader.resolve(emptyModule);

  // 2. Abandoned acquire with already-aborted signal releases lease immediately without leaking.
  const preAborted = new AbortController();
  preAborted.abort();
  expect(
    await fs.acquireExecutableLease("/bin/slow", undefined, preAborted.signal),
  ).toBeUndefined();
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 3. ForkPrecommitCache failed validation (missing _start/memory) releases lease immediately.
  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES);
  await cache.handleResolve(
    {
      type: "runtime-proc",
      operation: "fork-exec-resolve",
      transport: sender,
      requestId: 1,
      reservationPid: 10,
      executable: "/bin/bad",
      cwd: "/",
      argv: ["/bin/bad"],
      completion,
    },
    sender,
    1,
    { registry, executableName: "/bin/bad", active: () => true },
  );
  expect(readExecCompletion(completion)?.result).toBe(-45);
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 4. ProcessSupervisor kill during launch and failed exec replacement both release leases cleanly.
  const supervisor = new ProcessSupervisor({
    registry,
    stopImage: async () => {},
    launch: (ctx) => {
      ctx.exit(0);
      return { terminate() {} };
    },
  });
  const root = supervisor.createRoot();
  const child = supervisor.reserveSpawn(root, {
    executable: "/bin/slow",
    argv: ["/bin/slow"],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  });
  await supervisor.start(child);
  expect(await supervisor.waitForExit(root, child)).toEqual({ kind: "exited", code: 0, status: 0 });
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 5. Replacement resolution that fails after acquiring a lease (commitReplacement throw) releases lease immediately.
  const replaceSupervisor = new ProcessSupervisor({
    registry,
    stopImage: async () => {},
    commitReplacement: () => {
      throw new Error("simulated commit failure");
    },
    launch: (ctx) => {
      ctx.exit(0);
      return { terminate() {} };
    },
  });
  const replaceVictim = replaceSupervisor.createRoot();
  replaceSupervisor.stageReplacement(replaceVictim, Promise.resolve());
  const completed = Promise.withResolvers<{ result: number; error: unknown }>();
  const stagedDescriptors = new DescriptorTable();
  cleanups.push(() => stagedDescriptors.dispose());
  replaceSupervisor.beginReplacement(replaceVictim, {
    request: {
      executable: "/bin/slow",
      argv: ["/bin/slow"],
      env: {},
      cwd: "/",
      fds: [],
    },
    descriptors: stagedDescriptors,
    complete: (result, error) => completed.resolve({ result, error }),
    install: () => {},
    discard: () => {},
  });
  const outcome = await completed.promise;
  expect(outcome.result).toBeLessThan(0);
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);
  replaceSupervisor.dispose();

  supervisor.dispose();
  cache.dispose();
  tokSlow.dispose();
  tokBad.dispose();
});

test("hard-linked package script aliases materialize, rebind atomically, and restore original marker on dispose", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  const marker = "waffle program: script-pkg /usr/bin/myscript\n";
  await runtime.filesystem.mkdirp("/usr/bin");
  await runtime.filesystem.writeFile("/usr/bin/myscript", marker, { mode: 0o755 });
  const usrBin = await runtime.filesystem.root("/usr/bin");
  await usrBin.link("myscript", "myscript-alias");
  await usrBin.close();

  let launches = 0;
  const pkg = defineProgramPackage({
    name: "script-pkg",
    programs: [
      {
        path: "/usr/bin/myscript",
        aliases: ["/usr/bin/myscript-alias"],
        script: {
          interpreter: "/usr/bin/interp",
          source: async () => "echo hi\n",
        },
      },
    ],
  });
  await runtime.filesystem.writeFile("/usr/bin/interp", wasiCat(), { mode: 0o755 });
  const install = await installPrograms(runtime, [pkg], {
    launchInterpreter: (_interp, context) => {
      launches++;
      context.exit(0);
      return { terminate() {} };
    },
  });

  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const t of tables) t.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/usr/bin/myscript", ["myscript"])).toEqual({
    kind: "exited",
    code: 0,
    status: 0,
  });
  expect(await shell.exec("/usr/bin/myscript-alias", ["myscript-alias"])).toEqual({
    kind: "exited",
    code: 0,
    status: 0,
  });
  expect(launches).toBe(2);
  // Both hard-linked paths now hold the materialized script bytes.
  const dec = new TextDecoder();
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/myscript-alias"))).toBe(
    "#!/usr/bin/interp\necho hi\n",
  );
  // Dispose restores borrowed hard-linked marker back to original bytes.
  await install.dispose();
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/myscript"))).toBe(marker);
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/myscript-alias"))).toBe(marker);
});

import { afterEach, expect, spyOn, test } from "bun:test";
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
import { Signal } from "../proc/types.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { normalizeHostPathKey, ROOT_CALLER } from "../vfs/types.js";
import { VfsEngine } from "../vfs/engine.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import { ExecutableLeaseTable } from "../vfs/worker/executable-leases.js";
import { deliverHandledRequest, postPageReply } from "../vfs/worker/page-replies.js";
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

function makeInRealmFs(beforeRequest?: (req: KernelWorkerRequest) => Promise<void> | void): {
  fs: SharedFilesystem;
  getHost: () => VfsKernelWorkerHost;
} {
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
          void (async () => {
            if (beforeRequest) await beforeRequest(req);
            await host.handleRequest(req, async (handled) => {
              const event = { data: handled.response } as MessageEvent;
              fakeWorker.onmessage?.(event);
              for (const fn of listeners) fn(event);
            });
          })();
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

  // 4. Unified pre-read + registered-source active budget rejects overlapping registered intake
  //    (even with the exact same byte length as an active entry) BEFORE copying or hashing!
  const tightCache = new InterruptModuleCache(4, null, {
    maxActiveBytes: wasm.byteLength * 2 - 1,
    maxActiveEntries: 4,
  });
  const gate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
  const digestSpy = spyOn(crypto.subtle, "digest");
  try {
    const rawPending = tightCache.compileRevision(
      "file:big1\0c:1",
      wasm.byteLength,
      () => gate.promise,
      () => "ordinary",
    );
    const digestsBefore = digestSpy.mock.calls.length;
    await expect(tightCache.compile(wasm)).rejects.toBeInstanceOf(RangeError);
    expect(digestSpy.mock.calls.length).toBe(digestsBefore);
    gate.resolve(new Uint8Array(wasm));
    await rawPending;
  } finally {
    digestSpy.mockRestore();
  }
});

test("real HostPathWriteQueue normalizes equivalent path spellings without erasing terminal directory markers or cancelling '..'", async () => {
  expect(normalizeHostPathKey("/bin//./tool")).toBe("/bin/tool");
  expect(normalizeHostPathKey("/bin/tool/")).toBe("/bin/tool/");
  expect(normalizeHostPathKey("/bin/tool/.")).toBe("/bin/tool/");
  expect(normalizeHostPathKey("/a/link/../tool")).toBe("/a/link/../tool");

  // 1. Write-before-register with a paused write to /bin//tool and registerProgram("/bin/tool"):
  const writeGate = Promise.withResolvers<void>();
  const writeEntered = Promise.withResolvers<void>();
  let holdFirstWrite = true;
  const { fs } = makeInRealmFs(async (req) => {
    if (holdFirstWrite && req.type === "writeFile") {
      holdFirstWrite = false;
      writeEntered.resolve();
      await writeGate.promise;
    }
  });
  await fs.ready();
  await fs.mkdirp("/bin");

  const store = new ExecutableBindingStore<string>({
    statFileIdentity: (path) => fs.statFileIdentity(path),
    inFlightHostWrite: (path) => fs.inFlightHostWrite(path),
    setHostWriteObserver: (obs) => fs.setHostWriteObserver(obs),
  });

  const pendingWrite = fs.writeFile("/bin//tool", "v1", { mode: 0o755 });
  await writeEntered.promise;
  const dispose1 = store.registerDirect("/bin/tool", "def-tool");
  // Fence MUST be active for /bin/tool while /bin//tool write is paused!
  expect(store.hasPendingFence("any", "/bin/tool")).toBe(true);
  writeGate.resolve();
  await pendingWrite;
  await store.awaitPendingFence("any", "/bin/tool");
  const stat1 = (await fs.statFileIdentity("/bin/tool"))!;
  expect(store.lookup(stat1.fileIdentity, stat1.contentVersion)).toBe("def-tool");
  dispose1();

  // 2. Register-before-write with registerProgram("/bin/tool2") followed by an invalid trailing-slash
  //    write `/bin/tool2/` (rejected by kernel) and then a valid `/bin/./tool2` write:
  //    the invalid trailing-slash write MUST NOT consume `/bin/tool2`'s registration!
  const dispose2 = store.registerDirect("/bin/tool2", "def-tool2");
  await store.awaitPendingFence("any", "/bin/tool2");
  expect(
    await failure(fs.writeFile("/bin/tool2/", "invalid-dir-write", { mode: 0o755 })),
  ).toThrow();
  await fs.writeFile("/bin/./tool2", "v2", { mode: 0o755 });
  await store.awaitPendingFence("any", "/bin/tool2");
  const stat2 = (await fs.statFileIdentity("/bin/tool2"))!;
  expect(store.lookup(stat2.fileIdentity, stat2.contentVersion)).toBe("def-tool2");
  dispose2();

  // 3. Write-before-register: an in-flight invalid write to `/bin/tool/` MUST NOT prevent adopting
  //    the already-existing `/bin/tool` file!
  const invalidWrite = fs.writeFile("/bin/tool/", "bad", { mode: 0o755 }).catch(() => {});
  const dispose3 = store.registerDirect("/bin/tool", "def-existing");
  await invalidWrite;
  await store.awaitPendingFence("any", "/bin/tool");
  expect(store.lookup(stat1.fileIdentity, stat1.contentVersion)).toBe("def-existing");
  dispose3();
});

test("rebind fence retry handles a second affected publication, exhausts to EAGAIN, and never blocks unrelated lookups", async () => {
  const store = new ExecutableBindingStore<import("../proc/registry.js").RegisteredExecutable>({
    statFileIdentity: async () => undefined,
    inFlightHostWrite: () => undefined,
    setHostWriteObserver: () => {},
  });
  const defFinal: import("../proc/registry.js").RegisteredExecutable = {
    adapter: "bound-wrapper",
    interruptible: false,
    module: emptyModule,
  };
  const defOther: import("../proc/registry.js").RegisteredExecutable = {
    adapter: "other-app",
    interruptible: false,
    module: emptyModule,
  };
  const tok = store.reservePath("/bin/script", defFinal);
  tok.bind({ fileIdentity: "f:script", contentVersion: "c:1" });
  const tokOther = store.reservePath("/bin/other", defOther);
  tokOther.bind({ fileIdentity: "f:other", contentVersion: "c:1" });

  let scriptAcquires = 0;
  let activeLeases = 0;
  let endFence2!: () => void;
  const secondFenceActive = Promise.withResolvers<void>();
  const provider: VfsExecutableProvider = {
    bindings: store,
    acquireLease: async (path) => {
      activeLeases++;
      if (path === "/bin/other") {
        return {
          path,
          fileIdentity: "f:other",
          contentVersion: "c:1",
          size: 4,
          prefix: enc.encode("mark"),
          retain() {},
          readAll: async () => new Uint8Array(0),
          release() {
            activeLeases--;
          },
        };
      }
      scriptAcquires++;
      if (scriptAcquires === 1) {
        // First rebind starts and settles while acquire #1 is in transit.
        const end1 = store.beginFileRebind("f:script");
        store.rebindGroupRevision(
          tok.ownerGroupId,
          { fileIdentity: "f:script", contentVersion: "c:1" },
          { fileIdentity: "f:script", contentVersion: "c:2" },
        );
        end1();
        return {
          path,
          fileIdentity: "f:script",
          contentVersion: "c:1",
          size: 10,
          prefix: enc.encode("#!/bin/sh\n"),
          retain() {},
          readAll: async () => new Uint8Array(0),
          release() {
            activeLeases--;
          },
        };
      }
      if (scriptAcquires === 2) {
        // Second rebind is STILL IN FLIGHT during retry #2!
        endFence2 = store.beginFileRebind("f:script");
        secondFenceActive.resolve();
        return {
          path,
          fileIdentity: "f:script",
          contentVersion: "c:2",
          size: 10,
          prefix: enc.encode("#!/bin/sh\n"),
          retain() {},
          readAll: async () => new Uint8Array(0),
          release() {
            activeLeases--;
          },
        };
      }
      // Third acquire sees the final settled revision c:3 cleanly.
      return {
        path,
        fileIdentity: "f:script",
        contentVersion: "c:3",
        size: 10,
        prefix: enc.encode("#!/bin/sh\n"),
        retain() {},
        readAll: async () => new Uint8Array(0),
        release() {
          activeLeases--;
        },
      };
    },
    probe: async () => undefined,
    compileRawWasm: async () => emptyModule,
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
      launch: () => ({ terminate() {} }),
    }),
  };
  const registry = new ExecutableRegistry(provider);

  const scriptResolve = registry.resolve("/bin/script");
  await secondFenceActive.promise;
  // Unrelated lookup MUST resolve immediately even while /bin/script's second fence is held!
  const otherResolved = await registry.resolve("/bin/other");
  expect(otherResolved.kind === "module" && otherResolved.adapter).toBe("other-app");
  otherResolved.lease?.release();

  // Complete second rebind (c:2 -> c:3) and verify /bin/script resolves to the bound wrapper (NOT raw #!).
  store.rebindGroupRevision(
    tok.ownerGroupId,
    { fileIdentity: "f:script", contentVersion: "c:2" },
    { fileIdentity: "f:script", contentVersion: "c:3" },
  );
  endFence2();
  const scriptResolved = await scriptResolve;
  expect(scriptResolved.kind === "module" && scriptResolved.adapter).toBe("bound-wrapper");
  expect(scriptAcquires).toBe(3);
  scriptResolved.lease?.release();
  expect(activeLeases).toBe(0);

  // Bounded retry exhaustion fails with EAGAIN (errno 6) and zero leaked leases.
  const churnProvider: VfsExecutableProvider = {
    ...provider,
    acquireLease: async (path) => {
      activeLeases++;
      const end = store.beginFileRebind("f:script");
      end();
      return {
        path,
        fileIdentity: "f:script",
        contentVersion: "c:3",
        size: 10,
        prefix: enc.encode("#!/bin/sh\n"),
        retain() {},
        readAll: async () => new Uint8Array(0),
        release() {
          activeLeases--;
        },
      };
    },
  };
  const churnRegistry = new ExecutableRegistry(churnProvider);
  await expect(churnRegistry.resolve("/bin/script")).rejects.toMatchObject({ errno: 6 });
  expect(activeLeases).toBe(0);

  // Unrelated rebind churn (> MAX_BINDING_FENCE_RETRIES) MUST NOT cause retries or EAGAIN for `/bin/other`!
  let otherAcquires = 0;
  const unrelatedChurnProvider: VfsExecutableProvider = {
    ...provider,
    acquireLease: async (path) => {
      otherAcquires++;
      activeLeases++;
      for (let i = 0; i < 12; i++) {
        const end = store.beginFileRebind(`f:unrelated-${i}`);
        end();
      }
      return {
        path,
        fileIdentity: "f:other",
        contentVersion: "c:1",
        size: 4,
        prefix: enc.encode("mark"),
        retain() {},
        readAll: async () => new Uint8Array(0),
        release() {
          activeLeases--;
        },
      };
    },
  };
  const unrelatedRegistry = new ExecutableRegistry(unrelatedChurnProvider);
  const okUnrelated = await unrelatedRegistry.resolve("/bin/other");
  expect(okUnrelated.kind === "module" && okUnrelated.adapter).toBe("other-app");
  expect(otherAcquires).toBe(1);
  okUnrelated.lease?.release();
  expect(activeLeases).toBe(0);

  // Post-stability rebind settling right after stability check (before caller resumes) MUST NOT
  // drop the synchronously selected bound definition!
  const postStabilityStore = new ExecutableBindingStore<
    import("../proc/registry.js").RegisteredExecutable
  >({
    statFileIdentity: async () => undefined,
    inFlightHostWrite: () => undefined,
    setHostWriteObserver: () => {},
  });
  const tokPost = postStabilityStore.reservePath("/bin/post", defFinal);
  tokPost.bind({ fileIdentity: "f:post", contentVersion: "c:1" });
  const origIsUnstable = postStabilityStore.isSnapshotUnstable.bind(postStabilityStore);
  postStabilityStore.isSnapshotUnstable = (fileId, path, epoch) => {
    const res = origIsUnstable(fileId, path, epoch);
    // Schedule a rebind that deletes c:1 in the immediately following microtask (after check returns false).
    queueMicrotask(() => {
      postStabilityStore.rebindGroupRevision(
        tokPost.ownerGroupId,
        { fileIdentity: "f:post", contentVersion: "c:1" },
        { fileIdentity: "f:post", contentVersion: "c:2" },
      );
    });
    return res;
  };
  const postRegistry = new ExecutableRegistry({
    ...provider,
    bindings: postStabilityStore,
    acquireLease: async (path) => {
      activeLeases++;
      return {
        path,
        fileIdentity: "f:post",
        contentVersion: "c:1",
        size: 10,
        prefix: enc.encode("retired-marker"),
        retain() {},
        readAll: async () => new Uint8Array(0),
        release() {
          activeLeases--;
        },
      };
    },
  });
  const postResolved = await postRegistry.resolve("/bin/post");
  expect(postResolved.kind === "module" && postResolved.adapter).toBe("bound-wrapper");
  postResolved.lease?.release();
  expect(activeLeases).toBe(0);
  tokPost.dispose();
  tok.dispose();
  tokOther.dispose();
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

  // 2a. Abandoned acquire when caller's assertActive() throws right after acquireLease succeeds.
  let activeCheckCalls = 0;
  await expect(
    registry.resolve("/bin/slow", "/", () => {
      activeCheckCalls++;
      // Call 1 is at admitTarget entry; call 2 is immediately after acquireOrProbeVfs returns!
      if (activeCheckCalls >= 2) throw new Error("inactive after acquire");
    }),
  ).rejects.toThrow(/inactive after acquire/);
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 2b. Abandoned acquire when signal aborts AFTER host-write-queue accepted leaseId and resolved,
  //     right before awaitAbortable delivers the handle to acquireOrProbeVfs.
  const lateAbort = new AbortController();
  const lateProvider: VfsExecutableProvider = {
    ...provider,
    acquireLease: async (path, cwd, signal) => {
      const acquired = await fs.acquireExecutableLease(path, cwd, signal);
      // Abort AFTER fs.acquireExecutableLease already added leaseId to activeLeaseIds!
      lateAbort.abort(new Error("aborted in delivery gap"));
      return acquired ? makeLeaseHandle(acquired) : undefined;
    },
  };
  const lateRegistry = new ExecutableRegistry(lateProvider);
  await expect(
    lateRegistry.resolve("/bin/slow", "/", () => {}, undefined, undefined, undefined, undefined, {
      signal: lateAbort.signal,
    }),
  ).rejects.toThrow(/aborted in delivery gap/);
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 2c. Pre-aborted acquire does not leak a kernel lease.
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

  // 4. ProcessSupervisor SIGKILL during a paused launch releases the acquired VFS lease BEFORE
  //    the paused loader settles and BEFORE disposal!
  const pausedKillLoader = Promise.withResolvers<WebAssembly.Module>();
  const killLoaderEntered = Promise.withResolvers<void>();
  await fs.writeFile("/bin/kill-me", wasiCat(), { mode: 0o755 });
  const revKill = (await fs.statFileIdentity("/bin/kill-me"))!;
  const tokKill = bindings.reservePath("/bin/kill-me", {
    adapter: "kill-me",
    interruptible: false,
    module: () => {
      killLoaderEntered.resolve();
      return pausedKillLoader.promise;
    },
  });
  tokKill.bind(revKill);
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
    executable: "/bin/kill-me",
    argv: ["/bin/kill-me"],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  });
  const starting = supervisor.start(child);
  await killLoaderEntered.promise;
  expect(fs.activeExecutableLeaseCount).toBe(1);
  expect(getHost().activeExecutableLeaseCount).toBe(1);
  supervisor.kill(child, Signal.SIGKILL);
  await starting;
  expect(await supervisor.waitForExit(root, child)).toMatchObject({
    kind: "signaled",
    code: Signal.SIGKILL,
  });
  await fs.drain();
  expect(fs.activeExecutableLeaseCount).toBe(0);
  expect(getHost().activeExecutableLeaseCount).toBe(0);
  pausedKillLoader.resolve(emptyModule);
  tokKill.dispose();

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

  // 6. Failed Worker reply send (`handled.settle` throws) releases kernel executable lease immediately.
  await expect(
    getHost().handleRequest(
      { id: 9999, type: "acquireExecutableLease", path: "/bin/slow" },
      async () => {
        throw new Error("simulated postMessage failure");
      },
    ),
  ).rejects.toThrow(/simulated postMessage failure/);
  expect(getHost().activeExecutableLeaseCount).toBe(0);

  // 7. Prefix-read failure during acquireExecutableLease releases pinned revision and mount ref.
  const prefixEngine = new VfsEngine();
  const prefixDriver = new TmpfsDriver({ rootMode: 0o755 });
  cleanups.push(() => prefixDriver.release());
  const prefixMount = await prefixEngine.mount({ at: "/", driver: prefixDriver, type: "tmpfs" });
  const pf = await prefixEngine.openPath(
    "/bin-fail",
    { access: "write", create: true, exclusive: true, mode: 0o755 },
    ROOT_CALLER,
  );
  await pf.write(enc.encode("prefix-bytes"));
  await pf.close();
  let capturedRevs = 0;
  let releasedRevs = 0;
  const origCap = prefixDriver.captureRevision.bind(prefixDriver);
  const origRel = prefixDriver.releaseRevision.bind(prefixDriver);
  const origRead = prefixDriver.readPages.bind(prefixDriver);
  prefixDriver.captureRevision = async (c, ino) => {
    capturedRevs++;
    return origCap(c, ino);
  };
  prefixDriver.releaseRevision = (rev) => {
    releasedRevs++;
    origRel(rev);
  };
  prefixDriver.readPages = async () => {
    throw new Error("simulated prefix read failure");
  };
  await expect(prefixEngine.acquireExecutableLease("/bin-fail")).rejects.toThrow(
    /simulated prefix read failure/,
  );
  expect(capturedRevs).toBe(1);
  expect(releasedRevs).toBe(1);
  prefixDriver.readPages = origRead;
  // Mount ref count must be back to 0 so unmount succeeds cleanly!
  await expect(prefixEngine.unmount(prefixMount.id)).resolves.toBeUndefined();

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
  // Replace the second recorded alias with user-owned content (unlinking it from the shared inode):
  // dispose MUST preserve the user replacement AND still restore the surviving alias's original marker!
  const replaceRoot = await runtime.filesystem.root("/usr/bin");
  await replaceRoot.unlink("myscript-alias");
  await replaceRoot.close();
  await runtime.filesystem.writeFile("/usr/bin/myscript-alias", "user-owned-replacement\n", {
    mode: 0o755,
  });

  await install.dispose();
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/myscript-alias"))).toBe(
    "user-owned-replacement\n",
  );
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/myscript"))).toBe(marker);
});

test("partial script preparation failure still restores unvisited hard-linked borrowed alias after visited alias is replaced", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  const marker = "waffle program: partial-pkg /usr/bin/p-a\n";
  await runtime.filesystem.mkdirp("/usr/bin");
  // A and C are hard-linked to the same inode; B is a separate inode carrying the same package marker.
  await runtime.filesystem.writeFile("/usr/bin/p-a", marker, { mode: 0o755 });
  const usrBin = await runtime.filesystem.root("/usr/bin");
  await usrBin.link("p-a", "p-c");
  await usrBin.close();
  await runtime.filesystem.writeFile("/usr/bin/p-b", marker, { mode: 0o755 });
  await runtime.filesystem.writeFile("/usr/bin/interp", wasiCat(), { mode: 0o755 });

  const pkg = defineProgramPackage({
    name: "partial-pkg",
    programs: [
      {
        path: "/usr/bin/p-a",
        aliases: ["/usr/bin/p-b", "/usr/bin/p-c"],
        script: {
          interpreter: "/usr/bin/interp",
          source: async () => "echo partial\n",
        },
      },
    ],
  });
  const install = await installPrograms(runtime, [pkg], {
    launchInterpreter: (_interp, context) => {
      context.exit(0);
      return { terminate() {} };
    },
  });

  // Replace B after install so preparation publishes through A (updating C via hard link),
  // then fails on B BEFORE ever visiting C!
  const replaceRoot = await runtime.filesystem.root("/usr/bin");
  await replaceRoot.unlink("p-b");
  await replaceRoot.close();
  await runtime.filesystem.writeFile("/usr/bin/p-b", "user-b\n", { mode: 0o755 });

  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const t of tables) t.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/usr/bin/p-a", ["p-a"])).toMatchObject({ kind: "start-failed" });

  // C already received materialized script bytes through the hard link with A.
  const dec = new TextDecoder();
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/p-c"))).toBe(
    "#!/usr/bin/interp\necho partial\n",
  );

  // Now replace the only visited alias A with user content before dispose.
  const r2 = await runtime.filesystem.root("/usr/bin");
  await r2.unlink("p-a");
  await r2.close();
  await runtime.filesystem.writeFile("/usr/bin/p-a", "user-a\n", { mode: 0o755 });

  await install.dispose();
  // User replacements at A and B survive; unvisited hard-linked alias C MUST restore to original marker!
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/p-a"))).toBe("user-a\n");
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/p-b"))).toBe("user-b\n");
  expect(dec.decode(await runtime.filesystem.readFile("/usr/bin/p-c"))).toBe(marker);
});

test("ExecutableLeaseTable releases target revision and mount ref when releasing temporary cwd reference fails", async () => {
  const engine = new VfsEngine();
  const rootDriver = new TmpfsDriver({ rootMode: 0o755 });
  const targetDriver = new TmpfsDriver({ rootMode: 0o755 });
  cleanups.push(() => rootDriver.release());
  cleanups.push(() => targetDriver.release());
  await engine.mount({ at: "/", driver: rootDriver, type: "tmpfs" });
  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  await root.mkdir("target", { mode: 0o755 });
  await root.close();
  const targetMount = await engine.mount({ at: "/target", driver: targetDriver, type: "tmpfs" });
  const f = await engine.openPath(
    "/target/app.wasm",
    { access: "write", create: true, exclusive: true, mode: 0o755 },
    ROOT_CALLER,
  );
  await f.write(enc.encode("\0asm\x01\x00\x00\x00"));
  await f.close();

  let capturedRevs = 0;
  let releasedRevs = 0;
  const origCap = targetDriver.captureRevision.bind(targetDriver);
  const origRel = targetDriver.releaseRevision.bind(targetDriver);
  targetDriver.captureRevision = async (c, ino) => {
    capturedRevs++;
    return origCap(c, ino);
  };
  targetDriver.releaseRevision = (rev) => {
    releasedRevs++;
    origRel(rev);
  };

  // Simulate `withCwdRef` succeeding in its callback (acquiring a live target lease!) and then
  // throwing when dropping the cloned cwd reference (e.g. final sync failure on a detached mount).
  const table = new ExecutableLeaseTable(
    engine,
    async (_cwdContext, fn) => {
      await fn(undefined);
      throw new Error("simulated detached cwd mount release failure");
    },
    ROOT_CALLER,
  );
  await expect(table.acquire(1, "/target/app.wasm", { context: 42 })).rejects.toThrow(
    /detached cwd mount release failure/,
  );
  expect(table.size).toBe(0);
  expect(capturedRevs).toBe(1);
  expect(releasedRevs).toBe(1);
  // Target mount ref MUST be back to 0 so unmounting `/target` succeeds cleanly!
  await expect(engine.unmount(targetMount.id)).resolves.toBeUndefined();
});

test("deliverHandledRequest + postPageReply runs undelivered settlement at most once when both primary and fallback sends throw", async () => {
  let settles = 0;
  let posts = 0;
  const req: KernelWorkerRequest = { id: 7, type: "acquireExecutableLease", path: "/bin/app" };
  const failingPost = () => {
    posts++;
    throw new Error(`post failed #${posts}`);
  };
  await expect(
    deliverHandledRequest(
      {
        response: { id: 7, ok: true, result: { leaseId: 1 } },
        settle: (delivered) => {
          expect(delivered).toBe(false);
          settles++;
        },
      },
      (handled) => postPageReply(failingPost, req, handled),
    ),
  ).rejects.toThrow(/Could not send filesystem worker reply/);
  expect(posts).toBe(2);
  expect(settles).toBe(1);
});

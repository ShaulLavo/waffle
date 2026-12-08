import { afterEach, expect, test } from "bun:test";
import { createRuntime, DurableWriteError, Errno, VfsErrnoError, type Runtime } from "../index.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { DescriptorTable } from "../core/descriptors.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

const encode = (text: string) => new TextEncoder().encode(text);
const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const preview1WorkerUrl = new URL("../browser/preview1-worker.ts", import.meta.url).href;

function leb(value: number): number[] {
  const bytes: number[] = [];
  do {
    const part = value & 127;
    value >>>= 7;
    bytes.push(part | (value ? 128 : 0));
  } while (value);
  return bytes;
}

function sleb(value: number): number[] {
  const bytes: number[] = [];
  for (;;) {
    const part = value & 127;
    value >>= 7;
    const done = (value === 0 && !(part & 64)) || (value === -1 && !!(part & 64));
    bytes.push(part | (done ? 0 : 128));
    if (done) return bytes;
  }
}

function execExitCodeGuest(target: string): Uint8Array {
  const json = encode(
    JSON.stringify({ executable: target, argv: [target], env: {}, cwd: "/", fds: [] }),
  );
  const text = (s: string) => {
    const b = Array.from(encode(s));
    return leb(b.length).concat(b);
  };
  const sec = (id: number, body: number[]) => [id].concat(leb(body.length), body);
  // type 0: (i32, i32) -> i32  (runtime_proc.exec)
  // type 1: (i32) -> ()        (wasi_snapshot_preview1.proc_exit)
  // type 2: () -> ()           (_start)
  const types = sec(1, [3, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 0, 0]);
  const imports = sec(
    2,
    [2].concat(
      text("runtime_proc"),
      text("exec"),
      [0, 0],
      text("wasi_snapshot_preview1"),
      text("proc_exit"),
      [0, 1],
    ),
  );
  const funcs = sec(3, [1, 2]);
  const mem = sec(5, [1, 1, 1, 8]);
  const exports = sec(7, [2].concat(text("memory"), [2, 0], text("_start"), [0, 2]));
  // body: i32.const 0; i32.const 1024; i32.const len; call 0; i32.sub; call 1; end
  const ops = [0x41, 0, 0x41].concat(
    sleb(1024),
    [0x41],
    sleb(json.length),
    [0x10, 0, 0x6b, 0x10, 1, 0x0b],
  );
  const body = [0].concat(ops);
  const code = sec(10, [1].concat(leb(body.length), body));
  const dataPayload = [1, 0, 0x41].concat(sleb(1024), [0x0b], leb(json.length), Array.from(json));
  const data = sec(11, dataPayload);
  return Uint8Array.from(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(types, imports, funcs, mem, exports, code, data),
  );
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function caught(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject");
}

function makeRuntime(): Runtime {
  const runtime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
  });
  cleanups.push(() => runtime.dispose());
  return runtime;
}

class InMemoryKernelWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly kernel: VfsKernelWorkerHost;

  constructor(private readonly disk?: FaultingMemoryDisk) {
    super();
    const sharedDisk = disk;
    class LocalKernel extends VfsKernelWorkerHost {
      protected override async openIndexedDbDisk() {
        return { disk: sharedDisk ?? new FaultingMemoryDisk(), close: async () => {} };
      }
    }
    this.kernel = new LocalKernel((event) => {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: event })));
    });
  }

  postMessage(message: KernelWorkerRequest): void {
    void this.kernel.handleRequest(message).then(({ response }) => {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: response })));
    });
  }

  terminate(): void {
    void this.kernel.dispose().catch(() => {});
  }
}

function makeInRealmFs(storage: "memory" | "disk" = "memory", disk?: FaultingMemoryDisk) {
  let worker!: InMemoryKernelWorker;
  const fs = new SharedFilesystem({
    storage: storage === "disk" ? "indexeddb" : "memory",
    ...(storage === "disk" ? { name: `exec-modes-${crypto.randomUUID()}` } : {}),
    worker: () => {
      worker = new InMemoryKernelWorker(disk);
      return worker as unknown as Worker;
    },
  });
  cleanups.push(() => fs.dispose());
  return { fs, getWorker: () => worker };
}

test("VfsEngine.resolveExecutablePath evaluates guest credentials, ancestor search, non-regular nodes, and symlinks", async () => {
  const engine = new VfsEngine();
  const rootDriver = new TmpfsDriver({ rootMode: 0o755, uid: 0, gid: 0 });
  await engine.mount({ at: "/", driver: rootDriver, type: "tmpfs" });
  const root = await engine.openRoot("/", {}, ROOT_CALLER);
  cleanups.push(async () => {
    await root.close();
    await rootDriver.release();
  });

  // Root-owned (0:0) files: 0o700 is denied to guest 1000:1000, 0o645 is allowed via world +x.
  const rootOnly = await root.open("root-700", {
    access: "write",
    create: true,
    exclusive: true,
    mode: 0o700,
  });
  await rootOnly.close();
  const worldExec = await root.open("root-645", {
    access: "write",
    create: true,
    exclusive: true,
    mode: 0o645,
  });
  await worldExec.close();
  expect(await engine.resolveExecutablePath("/root-700")).toEqual({
    path: "/root-700",
    kind: "file",
    executable: false,
  });
  expect(await engine.resolveExecutablePath("/root-645")).toEqual({
    path: "/root-645",
    kind: "file",
    executable: true,
  });

  // Denied ancestor (0o600 dir containing 0o755 file owned by guest 1000:1000) -> EACCES.
  const guestCaller = { pid: 2, uid: 1000, gid: 1000, groups: [], umask: 0 };
  const dirApplied = await rootDriver.apply(guestCaller, {
    kind: "create",
    parent: rootDriver.rootInode,
    name: encode("locked"),
    nodeKind: "directory",
    mode: 0o600,
    uid: 1000,
    gid: 1000,
    exclusive: true,
  });
  await rootDriver.apply(guestCaller, {
    kind: "create",
    parent: dirApplied.inode!.ino,
    name: encode("run"),
    nodeKind: "file",
    mode: 0o755,
    uid: 1000,
    gid: 1000,
    exclusive: true,
  });
  expect(await caught(engine.resolveExecutablePath("/locked/run"))).toMatchObject({
    errno: Errno.EACCES,
  });

  // Non-regular targets: FIFO and device map to "other" (never "file").
  await rootDriver.apply(guestCaller, {
    kind: "create",
    parent: rootDriver.rootInode,
    name: encode("pipe-node"),
    nodeKind: "fifo",
    mode: 0o755,
    uid: 1000,
    gid: 1000,
    exclusive: true,
  });
  expect(await engine.resolveExecutablePath("/pipe-node")).toEqual({
    path: "/pipe-node",
    kind: "other",
  });

  // Symlink cases: final symlink preserved, intermediate dangling -> undefined, intermediate loop -> ELOOP, missing -> undefined.
  await root.symlink("missing-dir", "dangling");
  await root.symlink("loop-b", "loop-a");
  await root.symlink("loop-a", "loop-b");
  expect(await engine.resolveExecutablePath("/dangling/child")).toBeUndefined();
  expect(await caught(engine.resolveExecutablePath("/loop-a/child"))).toMatchObject({
    errno: Errno.ELOOP,
  });
  await root.symlink("/loop-a", "dir-loop");
  expect(await caught(engine.resolveExecutablePath("/dir-loop/child"))).toMatchObject({
    errno: Errno.ELOOP,
  });
  expect(await engine.resolveExecutablePath("/loop-a")).toEqual({
    path: "/loop-a",
    kind: "symlink",
    target: "loop-b",
  });
  expect(await engine.resolveExecutablePath("/does-not-exist")).toBeUndefined();

  // Registry rejects "other", denied ancestor (EACCES), and intermediate ELOOP directly.
  const registry = new ExecutableRegistry(async (path) => {
    try {
      return await engine.resolveExecutablePath(path);
    } catch (err) {
      if (err instanceof VfsErrnoError) {
        const wasiByPosix: Record<number, number> = {
          [Errno.EACCES]: 2,
          [Errno.ELOOP]: 32,
          [Errno.ENOENT]: 44,
          [Errno.ENOTDIR]: 54,
        };
        throw { errno: wasiByPosix[err.errno] ?? 29 };
      }
      throw err;
    }
  });
  registry.register("/pipe-node", { adapter: "t", module: emptyModule });
  registry.register("/locked/run", { adapter: "t", module: emptyModule });
  registry.register("/root-700", { adapter: "t", module: emptyModule });
  registry.register("/root-645", { adapter: "t", module: emptyModule });
  expect(await caught(registry.check("/pipe-node"))).toMatchObject({ code: "EACCES" });
  expect(await caught(registry.check("/locked/run"))).toMatchObject({ code: "EACCES" });
  expect(await caught(registry.check("/root-700"))).toMatchObject({ code: "EACCES" });
  expect(await caught(registry.check("/dir-loop/child"))).toMatchObject({ code: "ELOOP" });
  expect(await caught(registry.check("/loop-a"))).toMatchObject({ code: "ELOOP" });
  expect(await registry.check("/root-645")).toMatchObject({ adapter: "t" });
});

test("runtime surface outcomes enforce execute mode across exec, spawn, runtime.run, and access_start", async () => {
  const runtime = makeRuntime();
  const tables: DescriptorTable[] = [];
  cleanups.push(() => {
    for (const table of tables) table.dispose();
  });

  // Public filesystem projection exposes chmod and omits internal exec/installer helpers.
  expect(typeof runtime.filesystem.chmod).toBe("function");
  for (const hidden of [
    "resolveExecutable",
    "readExecutable",
    "matchFileContent",
    "replaceFileIfMatches",
  ]) {
    expect(hidden in runtime.filesystem).toBe(false);
    expect(Object.getOwnPropertyNames(runtime.filesystem)).not.toContain(hidden);
  }

  let loaderCalls = 0;
  let scriptPrepares = 0;
  runtime.registerAdapter("runner", (context) => {
    context.exit(0);
    return { terminate() {} };
  });
  await runtime.filesystem.writeFile("/bin/prog", "marker");
  runtime.registerProgram("/bin/prog", {
    adapter: "runner",
    source: async () => {
      loaderCalls++;
      return wasiCat();
    },
  });
  await runtime.filesystem.writeFile("/bin/interp", "interp");
  runtime.registerProgram("/bin/interp", {
    adapter: "runner",
    module: emptyModule,
    cooperative: true,
  });
  await runtime.filesystem.writeFile("/bin/reg-script", "script-marker");
  runtime.registerProgram("/bin/reg-script", {
    adapter: "runner",
    script: {
      interpreter: "/bin/interp",
      prepare: async () => {
        scriptPrepares++;
      },
    },
  });
  await runtime.filesystem.writeFile("/bin/shebang-0644", "#!/bin/interp\n");
  await runtime.filesystem.writeFile("/bin/shebang-0755", "#!/bin/interp\n", { mode: 0o755 });
  await runtime.filesystem.writeFile("/bin/plain-0755", "not wasm or shebang", { mode: 0o755 });
  await runtime.filesystem.writeFile("/bin/plain-0644", "not wasm or shebang");

  // Device target (/dev/null) -> EACCES.
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.access("/dev/null")).toBe(-2);
  expect(await shell.exec("/dev/null", ["null"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });

  // 0o644 registered binary & script -> EACCES across access, spawn, exec, runtime.run without loading.
  expect(await shell.access("/bin/prog")).toBe(-2);
  expect(await shell.exec("/bin/prog", ["prog"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect((await runtime.run("/bin/prog")).exit).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(await shell.exec("/bin/reg-script", ["reg-script"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(loaderCalls).toBe(0);
  expect(scriptPrepares).toBe(0);

  // Non-executable shebang (0o644) -> EACCES; executable shebang with 0o644 interpreter -> EACCES.
  expect(await shell.exec("/bin/shebang-0644", ["shebang"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(await shell.exec("/bin/shebang-0755", ["shebang"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });

  // Executable unregistered text (0o755) -> ENOEXEC on guest spawn & exec, EACCES on access_start & runtime.run.
  expect(await shell.access("/bin/plain-0755")).toBe(-2);
  expect(await shell.exec("/bin/plain-0755", ["plain"])).toMatchObject({
    kind: "start-failed",
    error: "ENOEXEC",
  });
  expect((await runtime.run("/bin/plain-0755")).exit).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(await shell.exec("/bin/plain-0644", ["plain"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });

  // Real exec() image replacement from a Wasm guest enforces execute mode before ENOEXEC.
  runtime.registerAdapter("preview1", (context, service) =>
    service.launchWorker(context, {
      worker: preview1WorkerUrl,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  for (const [name, target, expectedExitCode] of [
    ["/bin/exec-plain-0644", "/bin/plain-0644", 2], // WASI EACCES = 2
    ["/bin/exec-plain-0755", "/bin/plain-0755", 45], // WASI ENOEXEC = 45
    ["/bin/exec-prog-0644", "/bin/prog", 2], // WASI EACCES = 2
  ] as const) {
    await runtime.filesystem.writeFile(name, "tester", { mode: 0o755 });
    runtime.registerProgram(name, {
      adapter: "preview1",
      source: execExitCodeGuest(target),
    });
    expect(await shell.exec(name, [name])).toMatchObject({
      kind: "exited",
      code: expectedExitCode,
    });
  }

  // Symlink cases on live runtime: exec symlink, non-exec symlink, dangling, loop.
  const root = await runtime.filesystem.root("/");
  cleanups.push(() => root.close());
  await root.symlink("/bin/prog", "bin/link-prog");
  await root.symlink("/bin/missing-target", "bin/link-dangling");
  await root.symlink("link-loop-b", "bin/link-loop-a");
  await root.symlink("link-loop-a", "bin/link-loop-b");
  expect(await shell.exec("/bin/link-prog", ["link-prog"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  expect(await shell.exec("/bin/link-dangling", ["dangling"])).toMatchObject({
    kind: "start-failed",
    error: "ENOENT",
  });
  expect(await shell.exec("/bin/link-loop-a", ["loop"])).toMatchObject({
    kind: "start-failed",
    error: "ELOOP",
  });

  // chmod +x restores execution immediately (direct, symlink, and shebang + interpreter).
  await runtime.filesystem.chmod("/bin/prog", 0o755);
  await runtime.filesystem.chmod("/bin/interp", 0o755);
  expect(await shell.access("/bin/prog")).toBe(0);
  expect(await shell.exec("/bin/link-prog", ["link-prog"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect((await runtime.run("/bin/prog")).exit).toMatchObject({ kind: "exited", code: 0 });
  expect(await shell.exec("/bin/shebang-0755", ["shebang"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(loaderCalls).toBe(1);

  // Denied ancestor on real runtime -> EACCES.
  await runtime.filesystem.writeFile("/locked-dir/bin", "x", { mode: 0o755 });
  await runtime.filesystem.chmod("/locked-dir", 0o600);
  expect(await shell.exec("/locked-dir/bin", ["bin"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
});

test("ExecutableRegistry rejects non-executable shebang without reading bytes", async () => {
  let reads = 0;
  const registry = new ExecutableRegistry(
    (path) => ({ path, kind: "file", executable: false }),
    () => {
      reads++;
      return encode("#!/bin/sh\n");
    },
  );
  expect(await caught(registry.resolve("/bin/script"))).toMatchObject({ code: "EACCES" });
  expect(reads).toBe(0);
});

test("host writeFile, writeFileDurable, mode, and ifContent contracts on tmpfs and diskfs", async () => {
  const { fs, getWorker } = makeInRealmFs("memory");
  await fs.ready();

  // Bare string "exclusive" throws TypeError (and DurableWriteError with TypeError cause) before mkdir.
  const bareErr = await caught(
    fs.writeFile("/no-dir-a/f", "x", "exclusive" as unknown as undefined),
  );
  expect(bareErr).toBeInstanceOf(TypeError);
  expect(await fs.lookup("/no-dir-a")).toBeUndefined();

  const bareDurableErr = await caught(
    fs.writeFileDurable("/no-dir-b/f", "x", "exclusive" as unknown as undefined),
  );
  expect(bareDurableErr).toBeInstanceOf(DurableWriteError);
  expect((bareDurableErr as DurableWriteError).cause).toBeInstanceOf(TypeError);
  expect(await fs.lookup("/no-dir-b")).toBeUndefined();

  // Invalid modes fail before implicit parent mkdir.
  for (const badMode of [493.5, -1, Number.NaN, 0o1755, 0o4755, 0o2755]) {
    const dir = `/bad-mode-${String(badMode).replace(/[^a-z0-9]/gi, "_")}`;
    expect(await caught(fs.writeFile(`${dir}/f`, "x", { mode: badMode }))).toBeInstanceOf(
      RangeError,
    );
    expect(await fs.lookup(dir)).toBeUndefined();
    const durableErr = await caught(fs.writeFileDurable(`${dir}/f`, "x", { mode: badMode }));
    expect(durableErr).toBeInstanceOf(DurableWriteError);
    expect((durableErr as DurableWriteError).cause).toBeInstanceOf(RangeError);
    expect(await fs.lookup(dir)).toBeUndefined();
    expect(
      await caught(fs.host.writeFile("/direct-bad", encode("x"), { mode: badMode })),
    ).toMatchObject({ errno: Errno.EINVAL });
  }

  // Mutual exclusivity of ifContent with exclusive or mode.
  for (const combo of [
    { ifContent: encode("a"), exclusive: true },
    { ifContent: encode("a"), mode: 0o755 },
  ]) {
    expect(await caught(fs.writeFile("/combo/f", "b", combo))).toBeInstanceOf(TypeError);
    expect(await fs.lookup("/combo")).toBeUndefined();
    const durableCombo = await caught(fs.writeFileDurable("/combo/f", "b", combo));
    expect(durableCombo).toBeInstanceOf(DurableWriteError);
    expect((durableCombo as DurableWriteError).cause).toBeInstanceOf(TypeError);
    expect(await caught(fs.host.writeFile("/combo", encode("b"), combo))).toMatchObject({
      errno: Errno.EINVAL,
    });
  }

  // Accessor options are read once so a mutating getter cannot bypass validation or ifContent.
  await fs.writeFile("/getter-target", "original");
  let ifContentReads = 0;
  const mutatingIfContent = {
    get ifContent() {
      return ++ifContentReads === 1 ? encode("mismatch") : undefined;
    },
  };
  expect(
    await caught(fs.writeFile("/getter-target", "clobbered", mutatingIfContent)),
  ).toMatchObject({ errno: Errno.EAGAIN });
  expect(ifContentReads).toBe(1);
  expect(await fs.readText("/getter-target")).toBe("original");

  let goodThenBadModeReads = 0;
  const goodThenBadMode = {
    get mode() {
      return ++goodThenBadModeReads === 1 ? 0o755 : -1;
    },
  };
  await fs.writeFile("/getter-good-mode/f", "ok", goodThenBadMode);
  expect(goodThenBadModeReads).toBe(1);
  expect((await fs.stat("/getter-good-mode/f"))?.mode).toBe(0o755);

  let badThenGoodModeReads = 0;
  const badThenGoodMode = {
    get mode() {
      return ++badThenGoodModeReads === 1 ? -1 : 0o755;
    },
  };
  expect(await caught(fs.writeFile("/getter-bad-mode/f", "x", badThenGoodMode))).toBeInstanceOf(
    RangeError,
  );
  expect(badThenGoodModeReads).toBe(1);
  expect(await fs.lookup("/getter-bad-mode")).toBeUndefined();

  let durableBadModeReads = 0;
  const durableBadMode = {
    get mode() {
      return ++durableBadModeReads === 1 ? -1 : 0o755;
    },
  };
  const durableGetterErr = await caught(
    fs.writeFileDurable("/getter-bad-durable/f", "x", durableBadMode),
  );
  expect(durableGetterErr).toBeInstanceOf(DurableWriteError);
  expect((durableGetterErr as DurableWriteError).cause).toBeInstanceOf(RangeError);
  expect(durableBadModeReads).toBe(1);
  expect(await fs.lookup("/getter-bad-durable")).toBeUndefined();

  // mode: 0 succeeds; create applies mode verbatim; overwrite preserves mode and non-default owner.
  const tmpfsEngine = Reflect.get(getWorker().kernel, "engine") as VfsEngine;
  const customOwner = { ...ROOT_CALLER, uid: 2000, gid: 2001, umask: 0 };
  await fs.mkdirp("/owned-dir");
  await fs.chmod("/owned-dir", 0o777);
  const tmpOwnerRoot = await tmpfsEngine.openRoot("/owned-dir", {}, customOwner);
  const seededTmp = await tmpOwnerRoot.open("owned-tmp", {
    access: "write",
    create: true,
    exclusive: true,
    mode: 0o666,
  });
  await seededTmp.write(encode("v1"), { offset: 0n });
  await seededTmp.close();
  await tmpOwnerRoot.close();
  expect(await tmpfsEngine.statPath("/owned-dir/owned-tmp")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  await fs.writeFile("/owned-dir/owned-tmp", "v2", { mode: 0o600 });
  expect(await tmpfsEngine.statPath("/owned-dir/owned-tmp")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  await fs.writeFile("/owned-dir/owned-tmp", "v3", { ifContent: encode("v2") });
  expect(await tmpfsEngine.statPath("/owned-dir/owned-tmp")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  expect(await fs.readText("/owned-dir/owned-tmp")).toBe("v3");

  await fs.writeFile("/zero-mode", "secret", { mode: 0 });
  expect((await fs.stat("/zero-mode"))?.mode).toBe(0);
  await fs.writeFile("/exec-mode", "v1", { mode: 0o777 });
  expect((await fs.stat("/exec-mode"))?.mode).toBe(0o777);
  await fs.writeFile("/exec-mode", "v2", { mode: 0o600 });
  expect((await fs.stat("/exec-mode"))?.mode).toBe(0o777);
  expect(await fs.readText("/exec-mode")).toBe("v2");

  // ifContent: missing parent -> EAGAIN without creating parent directory.
  expect(
    await caught(fs.writeFile("/missing-parent/f", "next", { ifContent: encode("prev") })),
  ).toMatchObject({ errno: Errno.EAGAIN });
  expect(await fs.lookup("/missing-parent")).toBeUndefined();

  // ifContent: final symlink -> EAGAIN leaving symlink and target untouched.
  await fs.writeFile("/real-target", "orig");
  await fs.host.symlink("/real-target", "/sym-target");
  expect(
    await caught(fs.writeFile("/sym-target", "replaced", { ifContent: encode("orig") })),
  ).toMatchObject({ errno: Errno.EAGAIN });
  expect(await fs.readText("/real-target")).toBe("orig");
  expect((await fs.lookup("/sym-target"))?.kind).toBe("symlink");

  // ifContent succeeds in place even on a 0o000 file while preserving mode, and rejects mismatch.
  await fs.writeFile("/zero-mode", "updated-secret", { ifContent: encode("secret") });
  expect((await fs.stat("/zero-mode"))?.mode).toBe(0);
  expect(
    await caught(fs.writeFile("/zero-mode", "nope", { ifContent: encode("wrong") })),
  ).toMatchObject({ errno: Errno.EAGAIN });

  // ifContent on a read-only bind mount propagates EROFS (not EAGAIN).
  await fs.writeFile("/ro-src/file", "orig");
  const roSrcRoot = await fs.root("/ro-src");
  cleanups.push(() => roSrcRoot.close());
  await fs.mkdirp("/ro-mnt");
  await fs.mounts.bind(roSrcRoot, "/ro-mnt", { readOnly: true });
  expect(
    await caught(fs.writeFile("/ro-mnt/file", "new", { ifContent: encode("orig") })),
  ).toMatchObject({ errno: Errno.EROFS });
  expect(await fs.readText("/ro-src/file")).toBe("orig");

  // Diskfs: mode: 0, durable create persists mode across reopen, overwrite preserves mode & non-default owner, RO bind EROFS.
  const disk = new FaultingMemoryDisk();
  const diskRun1 = makeInRealmFs("disk", disk);
  await diskRun1.fs.ready();
  const diskEngine1 = Reflect.get(diskRun1.getWorker().kernel, "engine") as VfsEngine;
  await diskRun1.fs.mkdirp("/owned-dir");
  await diskRun1.fs.chmod("/owned-dir", 0o777);
  const diskOwnerRoot = await diskEngine1.openRoot("/owned-dir", {}, customOwner);
  const seededDisk = await diskOwnerRoot.open("d-owned", {
    access: "write",
    create: true,
    exclusive: true,
    mode: 0o666,
  });
  await seededDisk.write(encode("dv1"), { offset: 0n });
  await seededDisk.close();
  await diskOwnerRoot.close();
  expect(await diskEngine1.statPath("/owned-dir/d-owned")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  await diskRun1.fs.writeFile("/owned-dir/d-owned", "dv2", { mode: 0o600 });
  expect(await diskEngine1.statPath("/owned-dir/d-owned")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  await diskRun1.fs.writeFile("/owned-dir/d-owned", "dv3", { ifContent: encode("dv2") });
  expect(await diskEngine1.statPath("/owned-dir/d-owned")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });

  await diskRun1.fs.writeFile("/d-zero", "z", { mode: 0 });
  expect((await diskRun1.fs.stat("/d-zero"))?.mode).toBe(0);
  expect(await diskRun1.fs.writeFileDurable("/d-exec", "v1", { mode: 0o750 })).toEqual({
    path: "/d-exec",
    durable: true,
  });
  expect((await diskRun1.fs.stat("/d-exec"))?.mode).toBe(0o750);
  await diskRun1.fs.writeFile("/d-exec", "v2", { mode: 0o600 });
  expect((await diskRun1.fs.stat("/d-exec"))?.mode).toBe(0o750);
  await diskRun1.fs.writeFile("/d-exec", "v3", { ifContent: encode("v2") });
  expect((await diskRun1.fs.stat("/d-exec"))?.mode).toBe(0o750);
  await diskRun1.fs.writeFile("/d-ro-src/item", "keep");
  const diskRoRoot = await diskRun1.fs.root("/d-ro-src");
  await diskRun1.fs.mkdirp("/d-ro-mnt");
  await diskRun1.fs.mounts.bind(diskRoRoot, "/d-ro-mnt", { readOnly: true });
  expect(
    await caught(diskRun1.fs.writeFile("/d-ro-mnt/item", "x", { ifContent: encode("keep") })),
  ).toMatchObject({ errno: Errno.EROFS });
  await diskRoRoot.close();
  await diskRun1.fs.sync();
  await diskRun1.fs.dispose();

  // Reopen the persisted disk image and verify modes, owner, and content survived.
  const reopened = await DiskfsDriver.open(disk.cloneAfterCrash());
  cleanups.push(() => reopened.release());
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: reopened, type: "diskfs" });
  expect((await engine.statPath("/d-exec")).mode).toBe(0o750);
  expect((await engine.statPath("/d-zero")).mode).toBe(0);
  expect(await engine.statPath("/owned-dir/d-owned")).toMatchObject({
    mode: 0o666,
    uid: 2000,
    gid: 2001,
  });
  const reopenedRoot = await engine.openRoot("/", {}, ROOT_CALLER);
  try {
    expect(new TextDecoder().decode((await reopenedRoot.readFile("d-exec")).bytes)).toBe("v3");
    expect(new TextDecoder().decode((await reopenedRoot.readFile("d-zero")).bytes)).toBe("z");
    expect(new TextDecoder().decode((await reopenedRoot.readFile("owned-dir/d-owned")).bytes)).toBe(
      "dv3",
    );
  } finally {
    await reopenedRoot.close();
  }
});

test("host chmod covers files, directories, sticky/set-id bits, cross-mount symlinks, and RO mounts", async () => {
  const { fs } = makeInRealmFs("memory");
  await fs.ready();

  await fs.writeFile("/file", "data");
  await fs.mkdirp("/dir");
  await fs.chmod("/file", 0o755);
  expect((await fs.stat("/file"))?.mode).toBe(0o755);

  // Sticky bit allowed on directory, rejected with ENOTSUP on regular file.
  await fs.chmod("/dir", 0o1777);
  expect((await fs.stat("/dir"))?.mode).toBe(0o1777);
  expect(await caught(fs.chmod("/file", 0o1755))).toMatchObject({ errno: Errno.ENOTSUP });

  // Set-id bits rejected with ENOTSUP on both files and directories.
  for (const mode of [0o4755, 0o2755]) {
    expect(await caught(fs.chmod("/file", mode))).toMatchObject({ errno: Errno.ENOTSUP });
    expect(await caught(fs.chmod("/dir", mode))).toMatchObject({ errno: Errno.ENOTSUP });
  }

  // Out-of-range modes fail validation.
  for (const bad of [-1, 0o10000, 0.5, Number.NaN]) {
    expect(await caught(fs.chmod("/file", bad))).toBeInstanceOf(RangeError);
    expect(await caught(fs.host.chmod("/file", bad))).toMatchObject({ errno: Errno.EINVAL });
  }

  // Missing and dangling symlink targets -> ENOENT.
  expect(await caught(fs.chmod("/missing", 0o755))).toMatchObject({ errno: Errno.ENOENT });
  await fs.host.symlink("/no-such-target", "/dangling");
  expect(await caught(fs.chmod("/dangling", 0o755))).toMatchObject({ errno: Errno.ENOENT });

  // Absolute, cross-directory, and cross-mount symlinks follow to target's actual mount.
  await fs.writeFile("/other/target", "x");
  await fs.host.symlink("/other/target", "/dir/abs-link");
  await fs.chmod("/dir/abs-link", 0o700);
  expect((await fs.stat("/other/target"))?.mode).toBe(0o700);

  await fs.writeFile("/ro-src/file", "x");
  await fs.host.symlink("/other/target", "/ro-src/link-to-rw");
  const roRoot = await fs.root("/ro-src");
  cleanups.push(() => roRoot.close());
  await fs.mkdirp("/ro-mnt");
  await fs.mounts.bind(roRoot, "/ro-mnt", { readOnly: true });

  // Direct chmod on RO bind mount -> EROFS.
  expect(await caught(fs.chmod("/ro-mnt/file", 0o755))).toMatchObject({ errno: Errno.EROFS });
  // Symlink on writable mount -> target on RO bind mount -> EROFS.
  await fs.host.symlink("/ro-mnt/file", "/link-to-ro");
  expect(await caught(fs.chmod("/link-to-ro", 0o755))).toMatchObject({ errno: Errno.EROFS });
  // Symlink on RO bind mount -> target on writable mount -> succeeds on writable target!
  await fs.chmod("/ro-mnt/link-to-rw", 0o751);
  expect((await fs.stat("/other/target"))?.mode).toBe(0o751);
});

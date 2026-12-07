import { afterEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { installGitProgram } from "../../git/src/program.js";
import { createRuntime, Errno, type Runtime } from "../index.js";
import {
  defineProgramPackage,
  installPrograms,
  ProgramConflictError,
  type GuestLauncher,
  type ProgramPackage,
} from "../programs/index.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const workerUrl = new URL("../browser/preview1-worker.ts", import.meta.url).href;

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
  throw new Error("expected rejection");
}

function makeRuntime(
  options: {
    readonly launcher?: GuestLauncher;
    readonly intercept?: (req: KernelWorkerRequest) => Promise<void | "eio"> | void | "eio";
    readonly disk?: FaultingMemoryDisk;
  } = {},
) {
  const tables: DescriptorTable[] = [];
  let kernelHost!: VfsKernelWorkerHost;
  const { intercept, disk } = options;
  const useInRealm = intercept !== undefined || disk !== undefined;

  class InterceptKernel extends VfsKernelWorkerHost {
    protected override async openIndexedDbDisk() {
      return { disk: disk ?? new FaultingMemoryDisk(), close: async () => {} };
    }
  }

  class FakeWorker extends EventTarget {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    readonly kernel: VfsKernelWorkerHost;

    constructor() {
      super();
      this.kernel = new InterceptKernel((event) => {
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: event })));
      });
      kernelHost = this.kernel;
    }

    postMessage(message: KernelWorkerRequest): void {
      void this.dispatch(message);
    }

    private async dispatch(message: KernelWorkerRequest): Promise<void> {
      const verdict = await intercept?.(message);
      if (verdict === "eio") {
        queueMicrotask(() =>
          this.onmessage?.(
            new MessageEvent("message", {
              data: { id: message.id, ok: false, errno: Errno.EIO, message: "injected EIO" },
            }),
          ),
        );
        return;
      }
      const { response } = await this.kernel.handleRequest(message);
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: response })));
    }

    terminate(): void {
      void this.kernel.dispose().catch(() => {});
    }
  }

  const runtime = createRuntime({
    ...(options.launcher ? { programs: { launcher: options.launcher } } : {}),
    workers: {
      fs: useInRealm
        ? () => new FakeWorker() as unknown as Worker
        : new URL("../browser/fs-worker.ts", import.meta.url),
    },
    filesystem:
      disk !== undefined
        ? { storage: "indexeddb", name: `script-modes-${crypto.randomUUID()}` }
        : { storage: "memory" },
  });
  cleanups.push(async () => {
    await runtime.dispose();
    for (const table of tables) table.dispose();
  });
  return {
    runtime,
    tables,
    shell: () => createProgramShell(runtime, tables),
    getKernel: () => kernelHost,
  };
}

function preview1Launcher(): GuestLauncher {
  return (context, service) =>
    service.launchWorker(context, {
      worker: workerUrl,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    });
}

async function installInterpreter(runtime: Runtime, path = "/bin/interp"): Promise<void> {
  await runtime.programs.onDemand(
    defineProgramPackage({
      name: "interp",
      programs: [{ path, source: async () => wasiCat() }],
    }),
  );
}

function scriptPkg(
  name: string,
  path: string,
  aliases: readonly string[],
  source: () => Promise<string>,
  interpreter = "/bin/interp",
): ProgramPackage {
  return defineProgramPackage({
    name,
    programs: [{ path, aliases, script: { interpreter, source } }],
  });
}

function markerFor(pkgName: string, programPath: string): string {
  return `waffle program: ${pkgName} ${programPath}\n`;
}

async function readViaRoot(runtime: Runtime, path: string): Promise<string> {
  const root = await runtime.filesystem.root("/");
  try {
    return decode((await root.readFile(path.slice(1))).bytes);
  } finally {
    await root.close();
  }
}

test("installPrograms (direct and collection) and installGitProgram create 0o755 markers and preserve reused modes", async () => {
  const { runtime } = makeRuntime();

  // Public filesystem exposes chmod and hides private exec/installer hooks.
  expect(typeof runtime.filesystem.chmod).toBe("function");
  for (const internal of ["resolveExecutable", "matchFileContent", "replaceFileIfMatches"]) {
    expect(internal in runtime.filesystem).toBe(false);
  }

  // Direct installPrograms creates 0o755 markers.
  const directPkg = defineProgramPackage({
    name: "direct",
    programs: [{ path: "/usr/bin/dtool", aliases: ["/bin/dtool"], source: async () => wasiCat() }],
  });
  const direct = await installPrograms(runtime, [directPkg], { launcher: preview1Launcher() });
  expect((await runtime.filesystem.stat("/usr/bin/dtool"))?.mode).toBe(0o755);
  expect((await runtime.filesystem.stat("/bin/dtool"))?.mode).toBe(0o755);
  await direct.dispose();

  // Collection-owned install creates 0o755 markers and keeps reused marker's stored mode.
  const reusedMarker = markerFor("coll", "/usr/bin/ctool");
  await runtime.filesystem.writeFile("/bin/ctool", reusedMarker, { mode: 0o644 });
  const collPkg = defineProgramPackage({
    name: "coll",
    programs: [{ path: "/usr/bin/ctool", aliases: ["/bin/ctool"], source: async () => wasiCat() }],
  });
  await runtime.programs.onDemand(collPkg);
  expect((await runtime.filesystem.stat("/usr/bin/ctool"))?.mode).toBe(0o755);
  expect((await runtime.filesystem.stat("/bin/ctool"))?.mode).toBe(0o644);
  await runtime.programs.get("ctool")!.remove();
  expect((await runtime.filesystem.stat("/bin/ctool"))?.mode).toBe(0o644);

  // installGitProgram creates 0o755 and preserves reused stored mode.
  const gitInst = await installGitProgram(runtime, { source: "console.log('git');\n" });
  expect((await runtime.filesystem.stat(gitInst.path))?.mode).toBe(0o755);
  await gitInst.dispose();

  const gitContent = "#!/bin/bun\nconsole.log('reused');\n";
  await runtime.filesystem.writeFile("/usr/bin/git", gitContent, { mode: 0o644 });
  const reusedGit = await installGitProgram(runtime, { source: "console.log('reused');\n" });
  expect((await runtime.filesystem.stat(reusedGit.path))?.mode).toBe(0o644);
  await reusedGit.dispose();
  expect((await runtime.filesystem.stat("/usr/bin/git"))?.mode).toBe(0o644);
});

test("provision reuses matching markers on a read-only bind mount including 0o000 without writing", async () => {
  const { runtime } = makeRuntime();
  const marker = markerFor("ro-pkg", "/ro-bin/tool");
  await runtime.filesystem.writeFile("/backing/tool", marker, { mode: 0o755 });
  await runtime.filesystem.writeFile("/backing/tool-zero", marker, { mode: 0o000 });
  const backingRoot = await runtime.filesystem.root("/backing");
  cleanups.push(() => backingRoot.close());
  await runtime.filesystem.mkdirp("/ro-bin");
  await runtime.mounts.bind(backingRoot, "/ro-bin", { readOnly: true });

  const pkg = defineProgramPackage({
    name: "ro-pkg",
    programs: [
      { path: "/ro-bin/tool", aliases: ["/ro-bin/tool-zero"], source: async () => wasiCat() },
    ],
  });
  const inst = await installPrograms(runtime, [pkg], { launcher: preview1Launcher() });
  expect((await runtime.filesystem.stat("/ro-bin/tool"))?.mode).toBe(0o755);
  expect((await runtime.filesystem.stat("/ro-bin/tool-zero"))?.mode).toBe(0o000);
  await inst.dispose();
});

test("two-alias script preserves per-alias modes (0o700 enabled, 0o644 disabled) across materialization", async () => {
  const { runtime, shell } = makeRuntime();
  await installInterpreter(runtime);
  await runtime.programs.onDemand(
    scriptPkg("tool", "/usr/bin/tool", ["/bin/tool"], async () => "body\n"),
  );
  await runtime.filesystem.chmod("/usr/bin/tool", 0o700);
  await runtime.filesystem.chmod("/bin/tool", 0o644);

  const sh = await shell();
  expect(await sh.exec("/usr/bin/tool", ["tool"])).toMatchObject({ kind: "exited", code: 0 });
  expect(sh.output.join("")).toBe("#!/bin/interp\nbody\n");
  expect((await runtime.filesystem.stat("/usr/bin/tool"))?.mode).toBe(0o700);
  expect((await runtime.filesystem.stat("/bin/tool"))?.mode).toBe(0o644);
  expect(await sh.exec("/bin/tool", ["tool"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
});

test("chmod -x during script.source() await lets in-flight launch finish, keeps 0o644, and blocks next lookup", async () => {
  const { runtime, shell } = makeRuntime();
  await installInterpreter(runtime);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await runtime.programs.onDemand(
    scriptPkg("gated", "/usr/bin/gated", [], async () => {
      entered.resolve();
      await resume.promise;
      return "gated body\n";
    }),
  );

  const sh = await shell();
  const running = sh.exec("/usr/bin/gated", ["gated"]);
  await entered.promise;
  await runtime.filesystem.chmod("/usr/bin/gated", 0o644);
  resume.resolve();

  expect(await running).toMatchObject({ kind: "exited", code: 0 });
  expect((await runtime.filesystem.stat("/usr/bin/gated"))?.mode).toBe(0o644);
  expect(await sh.exec("/usr/bin/gated", ["gated"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
});

test("partial materialization retry with changed bytes updates independent aliases", async () => {
  let failSecondOnce = true;
  let attempts = 0;
  const indep = makeRuntime({
    intercept: (req) => {
      if (
        req.type === "writeFile" &&
        req.path === "/bin/retry-indep" &&
        req.ifContent !== undefined &&
        failSecondOnce
      ) {
        failSecondOnce = false;
        return "eio";
      }
      return undefined;
    },
  });
  await installInterpreter(indep.runtime);
  await indep.runtime.programs.onDemand(
    scriptPkg("retry-indep", "/usr/bin/retry-indep", ["/bin/retry-indep"], async () => {
      attempts++;
      return attempts === 1 ? "v1\n" : "v2\n";
    }),
  );
  const sh1 = await indep.shell();
  expect(await sh1.exec("/usr/bin/retry-indep", ["retry-indep"])).toMatchObject({
    kind: "start-failed",
  });
  expect(await sh1.exec("/usr/bin/retry-indep", ["retry-indep"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(await indep.runtime.filesystem.readText("/usr/bin/retry-indep")).toBe(
    "#!/bin/interp\nv2\n",
  );
  expect(await indep.runtime.filesystem.readText("/bin/retry-indep")).toBe("#!/bin/interp\nv2\n");
});

test("partial materialization retry with changed bytes updates hard-linked aliases", async () => {
  let failCOnce = true;
  let hlAttempts = 0;
  const hl = makeRuntime({
    intercept: (req) => {
      if (
        req.type === "writeFile" &&
        req.path === "/opt/bin/retry-hl" &&
        req.ifContent !== undefined &&
        failCOnce
      ) {
        failCOnce = false;
        return "eio";
      }
      return undefined;
    },
  });
  await installInterpreter(hl.runtime);
  const marker = markerFor("retry-hl", "/usr/bin/retry-hl");
  await hl.runtime.filesystem.writeFile("/usr/bin/retry-hl", marker, { mode: 0o755 });
  await hl.runtime.filesystem.mkdirp("/bin");
  const root = await hl.runtime.filesystem.root("/");
  await root.link("usr/bin/retry-hl", "bin/retry-hl");
  await root.close();
  await hl.runtime.filesystem.writeFile("/opt/bin/retry-hl", marker, { mode: 0o755 });
  await hl.runtime.programs.onDemand(
    scriptPkg("retry-hl", "/usr/bin/retry-hl", ["/bin/retry-hl", "/opt/bin/retry-hl"], async () => {
      hlAttempts++;
      return hlAttempts === 1 ? "hl-v1\n" : "hl-v2\n";
    }),
  );
  const sh2 = await hl.shell();
  expect(await sh2.exec("/usr/bin/retry-hl", ["retry-hl"])).toMatchObject({ kind: "start-failed" });
  expect(await sh2.exec("/usr/bin/retry-hl", ["retry-hl"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  for (const p of ["/usr/bin/retry-hl", "/bin/retry-hl", "/opt/bin/retry-hl"]) {
    expect(await hl.runtime.filesystem.readText(p)).toBe("#!/bin/interp\nhl-v2\n");
  }
});

test("fenced borrowed restore waits for paused open interpreter, preserves ino/mode, and reinstalls cleanly", async () => {
  const opened = Promise.withResolvers<void>();
  const allowRead = Promise.withResolvers<void>();
  const allowStop = Promise.withResolvers<void>();
  let bytesReadWhileDisposing = "";
  const { runtime, shell } = makeRuntime();
  await installInterpreter(runtime);
  const initial = markerFor("borrowed", "/usr/bin/bscript");
  await runtime.filesystem.writeFile("/usr/bin/bscript", initial, { mode: 0o700 });
  const inoBefore = (await runtime.filesystem.stat("/usr/bin/bscript"))?.ino;

  const customLaunch: GuestLauncher = async (context) => {
    const conn = runtime.filesystem.fork();
    const client = new VfsRuntimeClient(conn);
    const rootHandle = client.preopen("/");
    const resolved = client.resolve(rootHandle, "usr/bin/bscript", true, true);
    if (typeof resolved === "number" || resolved.node === undefined) {
      throw new Error("failed to resolve script");
    }
    client.retain(resolved.node);
    const node = resolved.node;
    opened.resolve();
    const reader = allowRead.promise.then(async () => {
      const buf = new Uint8Array(64);
      const n = client.read(node, [buf], 0);
      bytesReadWhileDisposing = decode(buf.subarray(0, n));
      client.release(node);
      client.dispose();
      await runtime.filesystem.quiesce(conn);
      context.exit(0);
    });
    void reader;
    return {
      terminate: async () => {
        await allowStop.promise;
      },
    };
  };

  const inst = await installPrograms(
    runtime,
    [
      scriptPkg(
        "borrowed",
        "/usr/bin/bscript",
        ["/usr/bin/bscript-owned"],
        async () => "live-payload\n",
      ),
    ],
    {
      launcher: customLaunch,
      launchInterpreter: (_interp, context, service) => customLaunch(context, service),
    },
  );

  const sh = await shell();
  const running = sh.exec("/usr/bin/bscript", ["bscript"]);
  await opened.promise;
  // Start dispose while interpreter holds the open descriptor; wait until uninstall removes the
  // owned sibling alias and drains (deterministic pre-fence checkpoint) before allowing the read.
  const disposing = inst.dispose();
  while ((await runtime.filesystem.lookup("/usr/bin/bscript-owned")) !== undefined) {
    // Wait for early owned-marker removal to commit in the fs worker.
  }
  await runtime.filesystem.drain();
  allowRead.resolve();
  await running;
  expect(bytesReadWhileDisposing).toBe("#!/bin/interp\nlive-payload\n");
  // Still paused inside handle.terminate(): file must still hold materialized bytes!
  expect(await runtime.filesystem.readText("/usr/bin/bscript")).toBe(
    "#!/bin/interp\nlive-payload\n",
  );
  allowStop.resolve();
  await disposing;

  // After fence completes: restored to initialMarker preserving ino and mode 0o700.
  expect(await runtime.filesystem.readText("/usr/bin/bscript")).toBe(initial);
  const afterStat = await runtime.filesystem.stat("/usr/bin/bscript");
  expect(afterStat?.ino).toBe(inoBefore);
  expect(afterStat?.mode).toBe(0o700);

  // Reinstall and run cleanly without conflict.
  const reinstalled = await installPrograms(
    runtime,
    [scriptPkg("borrowed", "/usr/bin/bscript", [], async () => "reinstalled\n")],
    {
      launcher: preview1Launcher(),
      launchInterpreter: (_interp, context, service) => preview1Launcher()(context, service),
    },
  );
  const shAgain = await shell();
  expect(await shAgain.exec("/usr/bin/bscript", ["bscript"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(shAgain.output.join("")).toBe("#!/bin/interp\nreinstalled\n");
  await reinstalled.dispose();
  expect(await runtime.filesystem.readText("/usr/bin/bscript")).toBe(initial);
});

test("disk-backed live borrowed script restores initialMarker preserving ino/mode and reinstalls cleanly", async () => {
  const disk = new FaultingMemoryDisk();
  const { runtime, shell } = makeRuntime({ disk });
  await installInterpreter(runtime);
  const initial = markerFor("disk-borrowed", "/usr/bin/dbscript");
  await runtime.filesystem.writeFileDurable("/usr/bin/dbscript", initial, { mode: 0o700 });
  const before = await runtime.filesystem.stat("/usr/bin/dbscript");
  expect(before?.mode).toBe(0o700);

  const inst = await installPrograms(
    runtime,
    [scriptPkg("disk-borrowed", "/usr/bin/dbscript", [], async () => "disk-v1\n")],
    {
      launcher: preview1Launcher(),
      launchInterpreter: (_interp, context, service) => preview1Launcher()(context, service),
    },
  );
  const sh1 = await shell();
  expect(await sh1.exec("/usr/bin/dbscript", ["dbscript"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(sh1.output.join("")).toBe("#!/bin/interp\ndisk-v1\n");

  await inst.dispose();
  expect(await runtime.filesystem.readText("/usr/bin/dbscript")).toBe(initial);
  const afterDispose = await runtime.filesystem.stat("/usr/bin/dbscript");
  expect(afterDispose?.ino).toBe(before?.ino);
  expect(afterDispose?.mode).toBe(0o700);

  // Reinstall against the restored persistent diskfs marker and run again.
  const inst2 = await installPrograms(
    runtime,
    [scriptPkg("disk-borrowed", "/usr/bin/dbscript", [], async () => "disk-v2\n")],
    {
      launcher: preview1Launcher(),
      launchInterpreter: (_interp, context, service) => preview1Launcher()(context, service),
    },
  );
  const sh2 = await shell();
  expect(await sh2.exec("/usr/bin/dbscript", ["dbscript"])).toMatchObject({
    kind: "exited",
    code: 0,
  });
  expect(sh2.output.join("")).toBe("#!/bin/interp\ndisk-v2\n");
  await inst2.dispose();
  await runtime.filesystem.sync();
  await runtime.dispose();

  // Verify the restored marker, inode, and mode persisted on diskfs across reopen.
  const reopened = await DiskfsDriver.open(disk.cloneAfterCrash());
  cleanups.push(() => reopened.release());
  const eng = new VfsEngine();
  await eng.mount({ at: "/", driver: reopened, type: "diskfs" });
  const diskStat = await eng.statPath("/usr/bin/dbscript");
  expect(before).toBeDefined();
  expect(Number(diskStat.ino)).toBe(before!.ino);
  expect(diskStat.mode).toBe(0o700);
  const root = await eng.openRoot("/");
  try {
    expect(decode((await root.readFile("usr/bin/dbscript")).bytes)).toBe(initial);
  } finally {
    await root.close();
  }
});

test(
  "failed activity.fence() skips borrowed script restoration",
  async () => {
    // Physical stop failure intentionally keeps the global runtime page guard until process exit;
    // run in an isolated subprocess so subsequent tests in this file retain a clean page.
    const indexPath = JSON.stringify(fileURLToPath(new URL("../index.ts", import.meta.url)));
    const programsPath = JSON.stringify(
      fileURLToPath(new URL("../programs/index.ts", import.meta.url)),
    );
    const descriptorsPath = JSON.stringify(
      fileURLToPath(new URL("../core/descriptors.ts", import.meta.url)),
    );
    const shellPath = JSON.stringify(
      fileURLToPath(new URL("./fixtures/program-shell.ts", import.meta.url)),
    );
    const fsWorkerHref = JSON.stringify(new URL("../browser/fs-worker.ts", import.meta.url).href);
    const script = `
      import { createRuntime } from ${indexPath};
      import { defineProgramPackage, installPrograms } from ${programsPath};
      import { DescriptorTable } from ${descriptorsPath};
      import { createProgramShell } from ${shellPath};
      const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
      const runtime = createRuntime({
        workers: { fs: ${fsWorkerHref} },
        filesystem: { storage: "memory" },
      });
      await runtime.filesystem.writeFile("/bin/interp", "interp", { mode: 0o755 });
      runtime.registerAdapter("interp", (ctx) => { ctx.exit(0); return { terminate() {} }; });
      runtime.registerProgram("/bin/interp", { adapter: "interp", module: emptyModule, cooperative: true });
      const marker = "waffle program: fence-fail /usr/bin/ff\\n";
      await runtime.filesystem.writeFile("/usr/bin/ff", marker, { mode: 0o755 });
      const stopError = new Error("physical stop failed");
      const failingLauncher = (ctx) => {
        ctx.exit(0);
        return { terminate: () => Promise.reject(stopError) };
      };
      const pkg = defineProgramPackage({
        name: "fence-fail",
        programs: [{
          path: "/usr/bin/ff",
          script: { interpreter: "/bin/interp", source: async () => "keep-on-fence-fail\\n" },
        }],
      });
      const inst = await installPrograms(runtime, [pkg], {
        launcher: failingLauncher,
        launchInterpreter: (_i, ctx, svc) => failingLauncher(ctx, svc),
      });
      const tables = [];
      const sh = await createProgramShell(runtime, tables);
      const res = await sh.exec("/usr/bin/ff", ["ff"]);
      if (res.kind !== "exited" || res.code !== 0) throw new Error("exec failed: " + JSON.stringify(res));
      let caughtErr;
      try { await inst.dispose(); } catch (err) { caughtErr = err; }
      if (caughtErr !== stopError) throw new Error("expected stopError, got: " + String(caughtErr));
      const text = await runtime.filesystem.readText("/usr/bin/ff");
      if (text !== "#!/bin/interp\\nkeep-on-fence-fail\\n") throw new Error("unexpected content: " + JSON.stringify(text));
      for (const t of tables) t.dispose();
      console.log("fence-fail-passed");
      process.exit(0);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    const stop = () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    };
    const deadline = setTimeout(stop, CHILD_LIMIT_MS);
    try {
      const code = await child.exited;
      expect(code, await stderr).toBe(0);
      expect(await stdout).toContain("fence-fail-passed");
    } finally {
      clearTimeout(deadline);
      stop();
      await child.exited;
      await Promise.all([stdout, stderr]);
    }
  },
  SUBPROCESS_TEST_MS,
);

test("collection-owned borrowed script settles cleanly on ordinary full runtime.dispose()", async () => {
  const disk = new FaultingMemoryDisk();
  const runA = makeRuntime({ disk });
  await installInterpreter(runA.runtime);
  const markerA = markerFor("pers", "/usr/bin/pers");
  await runA.runtime.filesystem.writeFile("/usr/bin/pers", markerA, { mode: 0o755 });
  await runA.runtime.programs.onDemand(
    scriptPkg("pers", "/usr/bin/pers", [], async () => "persisted-body\n"),
  );
  const shA = await runA.shell();
  expect(await shA.exec("/usr/bin/pers", ["pers"])).toMatchObject({ kind: "exited", code: 0 });
  await runA.runtime.dispose();
  // Verify materialized bytes remain intact on persistent disk.
  const reopened = await DiskfsDriver.open(disk.cloneAfterCrash());
  cleanups.push(() => reopened.release());
  const eng = new VfsEngine();
  await eng.mount({ at: "/", driver: reopened, type: "diskfs" });
  const r = await eng.openRoot("/");
  expect(decode((await r.readFile("usr/bin/pers")).bytes)).toBe("#!/bin/interp\npersisted-body\n");
  await r.close();
});

test("overlapping shutdown on collection-owned two-alias borrowed script stops before second restore and drain", async () => {
  const firstRestoreAdmitted = Promise.withResolvers<void>();
  const releaseFirstRestore = Promise.withResolvers<void>();
  let restoreWrites = 0;
  let drainsAfterAdmit = 0;
  let admittedFirstRestore = false;
  let watchRestore = false;

  const runB = makeRuntime({
    intercept: async (req) => {
      if (admittedFirstRestore && req.type === "drain") drainsAfterAdmit++;
      if (!watchRestore || req.type !== "writeFile" || req.ifContent === undefined) return;
      restoreWrites++;
      if (restoreWrites === 1) {
        admittedFirstRestore = true;
        firstRestoreAdmitted.resolve();
        await releaseFirstRestore.promise;
      }
    },
  });
  await installInterpreter(runB.runtime);
  const markerB = markerFor("overlap", "/usr/bin/ov");
  await runB.runtime.filesystem.writeFile("/usr/bin/ov", markerB, { mode: 0o755 });
  await runB.runtime.filesystem.writeFile("/bin/ov", markerB, { mode: 0o755 });
  await runB.runtime.programs.onDemand(
    scriptPkg("overlap", "/usr/bin/ov", ["/bin/ov"], async () => "overlap-body\n"),
  );
  const shB = await runB.shell();
  expect(await shB.exec("/usr/bin/ov", ["ov"])).toMatchObject({ kind: "exited", code: 0 });

  watchRestore = true;
  const removing = runB.runtime.programs.get("ov")!.remove();
  await firstRestoreAdmitted.promise;
  const disposing = runB.runtime.dispose();
  expect(runB.runtime.disposed).toBe(true);
  releaseFirstRestore.resolve();

  // Only runtime.dispose()'s own drainForDisposal runs after the first restore is admitted (1);
  // restoreBorrowedScripts skips both the second alias restore and its own runtime.filesystem.drain().
  await Promise.all([removing, disposing]);
  expect(restoreWrites).toBe(1);
  expect(drainsAfterAdmit).toBe(1);
});

test("byte-identical replacement on borrowed alias A survives while real alias B restores initialMarker", async () => {
  const caseA = makeRuntime();
  await installInterpreter(caseA.runtime);
  const markerA = markerFor("rep-a", "/usr/bin/rep-a");
  await caseA.runtime.filesystem.writeFile("/usr/bin/rep-a", markerA, { mode: 0o755 });
  await caseA.runtime.filesystem.writeFile("/bin/rep-a", markerA, { mode: 0o755 });
  await caseA.runtime.programs.onDemand(
    scriptPkg("rep-a", "/usr/bin/rep-a", ["/bin/rep-a"], async () => "same-bytes\n"),
  );
  const shA = await caseA.shell();
  expect(await shA.exec("/usr/bin/rep-a", ["rep-a"])).toMatchObject({ kind: "exited", code: 0 });
  const scriptBytes = "#!/bin/interp\nsame-bytes\n";
  await caseA.runtime.filesystem.remove("/usr/bin/rep-a");
  await caseA.runtime.filesystem.writeFile("/usr/bin/rep-a", scriptBytes, { mode: 0o755 });
  await caseA.runtime.programs.get("rep-a")!.remove();
  expect(await caseA.runtime.filesystem.readText("/usr/bin/rep-a")).toBe(scriptBytes);
  expect(await caseA.runtime.filesystem.readText("/bin/rep-a")).toBe(markerA);
});

test("combined interrupted-retry and replacement on hard-linked aliases restores surviving alias using latest published bytes", async () => {
  let failCOnce = true;
  let failBMatchOnce = true;
  let attempts = 0;
  let armedForBMatchFail = false;
  const caseB = makeRuntime({
    intercept: (req) => {
      if (
        req.type === "writeFile" &&
        req.path === "/opt/bin/combo" &&
        req.ifContent !== undefined &&
        failCOnce
      ) {
        failCOnce = false;
        return "eio";
      }
      if (
        armedForBMatchFail &&
        req.type === "matchFileContent" &&
        req.path === "/bin/combo" &&
        failBMatchOnce
      ) {
        failBMatchOnce = false;
        return "eio";
      }
      return undefined;
    },
  });
  await installInterpreter(caseB.runtime);
  const markerB = markerFor("combo", "/usr/bin/combo");
  await caseB.runtime.filesystem.writeFile("/usr/bin/combo", markerB, { mode: 0o755 });
  await caseB.runtime.filesystem.mkdirp("/bin");
  const rootB = await caseB.runtime.filesystem.root("/");
  await rootB.link("usr/bin/combo", "bin/combo");
  await rootB.close();
  await caseB.runtime.filesystem.writeFile("/opt/bin/combo", markerB, { mode: 0o755 });
  await caseB.runtime.programs.onDemand(
    scriptPkg("combo", "/usr/bin/combo", ["/bin/combo", "/opt/bin/combo"], async () => {
      attempts++;
      if (attempts === 2) armedForBMatchFail = true;
      return attempts === 1 ? "bytes1\n" : "bytes2\n";
    }),
  );
  const shB = await caseB.shell();
  // Attempt 1: publishes bytes1 via A, recognizes B, fails transiently at C.
  expect(await shB.exec("/usr/bin/combo", ["combo"])).toMatchObject({ kind: "start-failed" });
  // Attempt 2: publishes bytes2 via A, fails transiently during B's recognition matchFileContent.
  expect(await shB.exec("/usr/bin/combo", ["combo"])).toMatchObject({ kind: "start-failed" });
  // Replace A with a distinct regular inode holding bytes2, then dispose.
  const bytes2 = "#!/bin/interp\nbytes2\n";
  await caseB.runtime.filesystem.remove("/usr/bin/combo");
  await caseB.runtime.filesystem.writeFile("/usr/bin/combo", bytes2, { mode: 0o755 });
  await caseB.runtime.programs.get("combo")!.remove();
  // A's replacement survives untouched; surviving real hard link B is restored to initialMarker!
  expect(await caseB.runtime.filesystem.readText("/usr/bin/combo")).toBe(bytes2);
  expect(await caseB.runtime.filesystem.readText("/bin/combo")).toBe(markerB);
});

test("hard-linked aliases survive chmod 0o000 during script.source() await, restore preserving 0o000, and reinstall cleanly", async () => {
  const { runtime, shell } = makeRuntime();
  await installInterpreter(runtime);
  const marker = markerFor("hl-zero", "/usr/bin/hlz");
  await runtime.filesystem.writeFile("/usr/bin/hlz", marker, { mode: 0o755 });
  await runtime.filesystem.mkdirp("/bin");
  const root = await runtime.filesystem.root("/");
  await root.link("usr/bin/hlz", "bin/hlz");
  await root.close();

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pkg = scriptPkg("hl-zero", "/usr/bin/hlz", ["/bin/hlz"], async () => {
    entered.resolve();
    await resume.promise;
    return "hlz-body\n";
  });
  const inst = await installPrograms(runtime, [pkg], {
    launcher: preview1Launcher(),
    launchInterpreter: (_interp, context, service) => preview1Launcher()(context, service),
  });
  const sh = await shell();
  // Launch invokes script.source(); chmod 0o000 while awaiting it.
  const running = sh.exec("/usr/bin/hlz", ["hlz"]);
  await entered.promise;
  await runtime.filesystem.chmod("/usr/bin/hlz", 0o000);
  resume.resolve();
  // Materialization succeeds without self-conflict on the hard-linked 0o000 alias!
  // Note: the interpreter cat process cannot read 0o000, so it exits non-zero, which is expected;
  // what matters is admission & materialization succeeded (not start-failed / ProgramConflictError).
  expect(await running).toMatchObject({ kind: "exited" });
  expect((await runtime.filesystem.stat("/usr/bin/hlz"))?.mode).toBe(0o000);
  expect(await readViaRoot(runtime, "/usr/bin/hlz")).toBe("#!/bin/interp\nhlz-body\n");

  // Dispose restores initialMarker preserving 0o000.
  await inst.dispose();
  expect((await runtime.filesystem.stat("/usr/bin/hlz"))?.mode).toBe(0o000);
  expect(await readViaRoot(runtime, "/usr/bin/hlz")).toBe(marker);

  // Reinstall recognizes persisted 0o000 marker; execution stays EACCES until chmod 0o700.
  const inst2 = await installPrograms(
    runtime,
    [scriptPkg("hl-zero", "/usr/bin/hlz", ["/bin/hlz"], async () => "hlz-relaunch\n")],
    {
      launcher: preview1Launcher(),
      launchInterpreter: (_interp, context, service) => preview1Launcher()(context, service),
    },
  );
  expect(await sh.exec("/usr/bin/hlz", ["hlz"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  });
  await runtime.filesystem.chmod("/usr/bin/hlz", 0o700);
  const sh2 = await shell();
  expect(await sh2.exec("/usr/bin/hlz", ["hlz"])).toMatchObject({ kind: "exited", code: 0 });
  expect(sh2.output.join("")).toBe("#!/bin/interp\nhlz-relaunch\n");
  await inst2.dispose();
});

test("replaced marker during script materialization throws ProgramConflictError", async () => {
  const { runtime } = makeRuntime();
  await installInterpreter(runtime);
  await runtime.programs.onDemand(
    scriptPkg("conflict", "/usr/bin/conf", ["/bin/conf"], async () => "payload\n"),
  );
  await runtime.filesystem.writeFile("/bin/conf", "tampered");
  const err = await caught(runtime.programs.preload("conf"));
  expect(err).toBeInstanceOf(ProgramConflictError);
  expect((err as ProgramConflictError).path).toBe("/bin/conf");
});

test("installing over an existing synthetic procfs regular file throws ProgramConflictError", async () => {
  const { runtime } = makeRuntime();
  await installInterpreter(runtime);
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const writer = input.writable.getWriter();
  const child = runtime.spawn("/bin/interp", [], { stdin: input.readable });
  try {
    let procPath: string | undefined;
    while (!procPath) {
      const entries = await runtime.filesystem.listFiles("/proc");
      procPath = entries.find((name) => /^\/proc\/\d+\/status$/.test(name));
    }
    const before = await runtime.filesystem.readText(procPath);
    expect(before).toBeDefined();

    const pkg = defineProgramPackage({
      name: "proc-collision",
      programs: [{ path: procPath, source: async () => new Uint8Array() }],
    });
    const err = await caught(installPrograms(runtime, [pkg]));
    expect(err).toBeInstanceOf(ProgramConflictError);
    expect((err as ProgramConflictError).path).toBe(procPath);
    expect(await runtime.filesystem.readText(procPath)).toBe(before);
  } finally {
    await writer.close();
    await child.result;
  }
});

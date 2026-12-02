import { describe, expect, test } from "bun:test";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import { DevfsDriver } from "../vfs/devfs.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  DEFAULT_EXECUTABLE_PROFILE,
  VfsCompileCache,
  WAFFLE_RESOURCE_FD_ENV,
  execProcessImage,
  readRevisionRange,
  resolveProcessResourceRoot,
} from "../vfs/exec/index.js";
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  KernelMemfd,
  KernelProcessTable,
  MAX_OPEN_FDS_PER_PROCESS,
  MappingFlags,
  MappingProt,
  MemfdSeal,
  mapProcessDescriptor,
} from "../vfs/kernel/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Build a minimal valid MVP WebAssembly module exporting `run(): i32` returning `val` (0..63). */
function makeConstWasm(
  val: number,
  options?: {
    readonly customSection?: string;
    readonly memoryPages?: number;
    readonly importModule?: string;
  },
): Uint8Array<ArrayBuffer> {
  const parts: number[] = [
    0x00,
    0x61,
    0x73,
    0x6d, // \0asm
    0x01,
    0x00,
    0x00,
    0x00, // version 1
  ];
  // Type section: type 0: () -> i32; optional type 1: () -> () for import
  if (options?.importModule) {
    parts.push(0x01, 0x08, 0x02, 0x60, 0x00, 0x01, 0x7f, 0x60, 0x00, 0x00);
    const modBytes = enc.encode(options.importModule);
    const fieldBytes = enc.encode("f");
    const secLen = 1 + 1 + modBytes.byteLength + 1 + fieldBytes.byteLength + 2;
    parts.push(
      0x02,
      secLen,
      0x01,
      modBytes.byteLength,
      ...modBytes,
      fieldBytes.byteLength,
      ...fieldBytes,
      0x00,
      0x01,
    );
  } else {
    parts.push(0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f);
  }
  const funcIdx = options?.importModule ? 1 : 0;
  // Function section: 1 local func of type 0
  parts.push(0x03, 0x02, 0x01, 0x00);
  // Optional Memory section (id 5)
  if (options?.memoryPages !== undefined) {
    const pages = options.memoryPages;
    const leb: number[] = [];
    let v = pages;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      leb.push(b);
    } while (v !== 0);
    parts.push(0x05, 2 + leb.length, 0x01, 0x00, ...leb);
  }
  // Export section: "run" -> funcIdx
  parts.push(0x07, 0x07, 0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, funcIdx);
  // Code section: i32.const val; end
  parts.push(0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, val & 0x3f, 0x0b);
  // Optional custom section (id 0), e.g. "linking" to verify fail-closed interrupt admission
  if (options?.customSection) {
    const name = enc.encode(options.customSection);
    parts.push(0x00, 1 + name.byteLength + 1, name.byteLength, ...name, 0x01);
  }
  return new Uint8Array(parts);
}

function runConstModule(mod: WebAssembly.Module): number {
  const inst = new WebAssembly.Instance(mod);
  return (inst.exports.run as () => number)();
}

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${errno}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(errno);
  }
}

async function writeFile(
  engine: VfsEngine,
  path: string,
  bytes: Uint8Array,
  mode = 0o644,
): Promise<void> {
  const f = await engine.openPath(
    path,
    { access: "write", create: true, truncate: true, mode },
    ROOT_CALLER,
  );
  try {
    await f.write(bytes);
  } finally {
    await f.close();
  }
}

async function chmodPath(engine: VfsEngine, path: string, mode: number): Promise<void> {
  const p = await engine.openParentRootForPath(path, ROOT_CALLER);
  try {
    await p.parentRoot.chmod(p.leaf, mode);
  } finally {
    await p.parentRoot.close();
  }
}

describe("VFS Phase 3: Publish & Execute (K1 Wasm admission, waffle:resources, §11.4 mappings)", () => {
  test("K1-A/K1-B: ordinary VFS Wasm admission, chmod revalidation without recompile, overwrite invalidation, digest dedup, and adoption on tmpfs + diskfs", async () => {
    const backends: readonly ("tmpfs" | "diskfs")[] = ["tmpfs", "diskfs"];
    for (const backend of backends) {
      const engine = new VfsEngine();
      let diskDriver: DiskfsDriver | undefined;
      if (backend === "tmpfs") {
        await engine.mountDefaultEphemeral();
      } else {
        const disk = new FaultingMemoryDisk();
        diskDriver = await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          volumeId: "vol-k1-test",
        });
        await engine.mount({ at: "/", driver: diskDriver });
      }

      try {
        const cache = new VfsCompileCache();
        const wasmV1 = makeConstWasm(7);
        const wasmV2 = makeConstWasm(42);
        const nonRoot: CallerContext = { pid: 10, uid: 1000, gid: 1000, umask: 0o022 };

        const root = await engine.openRoot("/");
        await root.mkdir("bin", { mode: 0o755 });
        await root.close();

        // 1. Write raw Wasm with 0o644 -> non-root exec rejected with EACCES
        await writeFile(engine, "/bin/calc.wasm", wasmV1, 0o644);
        await expectErrno(cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot), Errno.EACCES);

        // 2. chmod +x -> admits, compiles real Wasm, executes run() === 7
        await chmodPath(engine, "/bin/calc.wasm", 0o755);
        const a1 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot);
        expect(a1.compileCacheHit).toBe(false);
        expect(a1.metadataOnlyHit).toBe(false);
        expect(runConstModule(a1.module)).toBe(7);
        expect(cache.stats.compileMisses).toBe(1);
        await a1.release();

        // 3. Re-admit same file -> metadata-only compile cache HIT with ZERO driver.readPages() calls!
        const activeDriver = a1.lease.imageLease.driver;
        const origReadPages = activeDriver.readPages.bind(activeDriver);
        let pageReads = 0;
        activeDriver.readPages = (rev, start, count) => {
          pageReads++;
          return origReadPages(rev, start, count);
        };
        const a2 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot);
        activeDriver.readPages = origReadPages;
        expect(pageReads).toBe(0);
        expect(a2.compileCacheHit).toBe(true);
        expect(a2.digestCacheHit).toBe(true);
        expect(a2.metadataOnlyHit).toBe(true);
        expect(runConstModule(a2.module)).toBe(7);
        expect(cache.stats.compileMisses).toBe(1);
        expect(cache.stats.metadataOnlyHits).toBe(1);
        await a2.release();

        // 4. chmod invalidates permission decision immediately WITHOUT recompiling identical bytes!
        await chmodPath(engine, "/bin/calc.wasm", 0o644);
        await expectErrno(cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot), Errno.EACCES);
        await chmodPath(engine, "/bin/calc.wasm", 0o755);
        const a3 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot);
        expect(a3.compileCacheHit).toBe(true);
        expect(a3.metadataOnlyHit).toBe(true);
        expect(cache.stats.compileMisses).toBe(1);
        expect(runConstModule(a3.module)).toBe(7);
        await a3.release();

        // 5. Overwrite same path with Wasm v2 -> cache MISS, compiles v2, executes run() === 42!
        await writeFile(engine, "/bin/calc.wasm", wasmV2, 0o755);
        const a4 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot);
        expect(a4.compileCacheHit).toBe(false);
        expect(runConstModule(a4.module)).toBe(42);
        expect(cache.stats.compileMisses).toBe(2);
        await a4.release();

        // 6. Distinct path with identical v2 bytes -> compile cache HIT via verified SHA-256 digest!
        await writeFile(engine, "/bin/calc-copy.wasm", wasmV2, 0o755);
        const a5 = await cache.admitExecutable(engine, "/bin/calc-copy.wasm", nonRoot);
        expect(a5.compileCacheHit).toBe(true);
        expect(a5.digestCacheHit).toBe(false);
        expect(cache.stats.compileMisses).toBe(2);
        expect(runConstModule(a5.module)).toBe(42);
        await a5.release();

        // 7. Real interruptible admission routes through Waffle's interrupt rewriter:
        //    ordinary Wasm gets genuinely instrumented (imports runtime_proc.interrupted),
        //    while relocatable objects ("linking" custom section) are rejected with ENOEXEC!
        const a6 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot, {
          profile: { ...DEFAULT_EXECUTABLE_PROFILE, interruptible: true },
        });
        expect(a6.compileCacheHit).toBe(false);
        expect(cache.stats.compileMisses).toBe(3);
        const intImports = WebAssembly.Module.imports(a6.module);
        expect(
          intImports.some((imp) => imp.module === "runtime_proc" && imp.name === "__waffle_fatal"),
        ).toBe(true);
        const intImportObj: Record<string, Record<string, WebAssembly.ImportValue>> = {};
        for (const imp of intImports) {
          intImportObj[imp.module] ??= {};
          intImportObj[imp.module]![imp.name] = () => 0;
        }
        const intInst = new WebAssembly.Instance(a6.module, intImportObj);
        expect((intInst.exports.run as () => number)()).toBe(42);
        await a6.release();

        await writeFile(
          engine,
          "/bin/reloc.wasm",
          makeConstWasm(42, { customSection: "linking" }),
          0o755,
        );
        await expectErrno(
          cache.admitExecutable(engine, "/bin/reloc.wasm", nonRoot, {
            profile: { ...DEFAULT_EXECUTABLE_PROFILE, interruptible: true },
          }),
          Errno.ENOEXEC,
        );

        // Disallowed import module -> ENOEXEC; memory exceeding profile ceiling -> ENOMEM
        await writeFile(
          engine,
          "/bin/bad-imp.wasm",
          makeConstWasm(1, { importModule: "forbidden_host" }),
          0o755,
        );
        await expectErrno(
          cache.admitExecutable(engine, "/bin/bad-imp.wasm", nonRoot),
          Errno.ENOEXEC,
        );
        await writeFile(
          engine,
          "/bin/huge-mem.wasm",
          makeConstWasm(1, { memoryPages: 8192 }),
          0o755,
        );
        await expectErrno(
          cache.admitExecutable(engine, "/bin/huge-mem.wasm", nonRoot),
          Errno.ENOMEM,
        );

        // Unambiguous profile keys (["a,b"] vs ["a", "b"]) + custom validateWasm defensive copy!
        const pKeyA = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot, {
          profile: { ...DEFAULT_EXECUTABLE_PROFILE, features: ["a,b"] },
          validateWasm: (bytes) => {
            bytes[0] = 0xff; // mutating defensive copy must NOT corrupt compiled bytes!
          },
        });
        const pKeyB = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot, {
          profile: { ...DEFAULT_EXECUTABLE_PROFILE, features: ["a", "b"] },
        });
        expect(pKeyA.profileKey).not.toBe(pKeyB.profileKey);
        expect(runConstModule(pKeyA.module)).toBe(42);
        expect(runConstModule(pKeyB.module)).toBe(42);
        await pKeyA.release();
        await pKeyB.release();

        // Persisted diskfs stage digest enables 0-readPages metadata-only hit on a BRAND NEW file!
        if (diskDriver) {
          const stage = await diskDriver.openFileStage({ mode: 0o755, uid: 0, gid: 0 });
          await diskDriver.appendFileStage(stage, wasmV1);
          const binStat = await engine.statPath("/bin", { follow: true, caller: ROOT_CALLER });
          await diskDriver.commitFileStage(stage, binStat.ino, enc.encode("staged-v1.wasm"), {
            exclusive: true,
          });
          let stagedReads = 0;
          const origDiskRead = diskDriver.readPages.bind(diskDriver);
          diskDriver.readPages = (rev, start, count) => {
            stagedReads++;
            return origDiskRead(rev, start, count);
          };
          const aStaged = await cache.admitExecutable(engine, "/bin/staged-v1.wasm", nonRoot);
          diskDriver.readPages = origDiskRead;
          expect(stagedReads).toBe(0);
          expect(aStaged.metadataOnlyHit).toBe(true);
          expect(runConstModule(aStaged.module)).toBe(7);
          await aStaged.release();
        }

        // 8. Exact-byte adoption promotes mode 0o644 -> 0o755 without altering contentVersion, rejects stale
        await writeFile(engine, "/bin/adopt.wasm", wasmV1, 0o644);
        const stBefore = await engine.statPath("/bin/adopt.wasm", {
          follow: true,
          caller: ROOT_CALLER,
        });
        await expectErrno(
          cache.adoptExecutable(engine, "/bin/adopt.wasm", {
            file: stBefore.version.file,
            content: "stale-content-version",
          }),
          Errno.ESTALE,
        );
        const adopted = await cache.adoptExecutable(engine, "/bin/adopt.wasm", stBefore.version);
        expect(adopted.lease.contentVersion).toBe(stBefore.version.content);
        expect(adopted.compileCacheHit).toBe(true); // v1 already compiled!
        expect(runConstModule(adopted.module)).toBe(7);
        const stAfter = await engine.statPath("/bin/adopt.wasm", {
          follow: true,
          caller: ROOT_CALLER,
        });
        expect(stAfter.mode & 0o111).toBe(0o111);
        expect(stAfter.version.content).toBe(stBefore.version.content);
        await adopted.release();
      } finally {
        if (diskDriver) await diskDriver.release();
      }
    }
  });

  test("K1 admission guards: ENOEXEC, noexec mount, #! shebang recursion/ELOOP, failed-compile eviction, and TOCTOU /proc/<pid>/exe pinning", async () => {
    const engine = new VfsEngine();
    const processTable = new KernelProcessTable(engine);
    const devfs = new DevfsDriver({ hooks: processTable.createDevfsHooks() });
    const procfs = new ProcfsDriver(processTable.createProcfsHooks());
    await engine.mountDefaultEphemeral({ devfs, procfs });

    // Mount a noexec tmpfs at /data
    const noexecDriver = new TmpfsDriver({ budget: engine.tmpfsBudget });
    await engine.mount({ at: "/data", driver: noexecDriver, noexec: true, createMountPoint: true });

    const root = await engine.openRoot("/");
    await root.mkdir("bin", { mode: 0o755 });
    await root.close();

    const cache = new VfsCompileCache();
    const wasmV1 = makeConstWasm(11);
    const wasmV2 = makeConstWasm(55);

    // 1. Non-Wasm -> ENOEXEC; directory -> EACCES; noexec mount -> EACCES
    await writeFile(engine, "/bin/not-wasm", enc.encode("plain text"), 0o755);
    await expectErrno(cache.admitExecutable(engine, "/bin/not-wasm"), Errno.ENOEXEC);
    await expectErrno(cache.admitExecutable(engine, "/bin"), Errno.EACCES);

    await writeFile(engine, "/data/blocked.wasm", wasmV1, 0o755);
    await expectErrno(cache.admitExecutable(engine, "/data/blocked.wasm"), Errno.EACCES);

    // 2. #! shebang script resolves interpreter Wasm, rewrites argv, pins scriptLease, and works with adoptExecutable!
    await writeFile(engine, "/bin/interp.wasm", wasmV1, 0o755);
    await writeFile(
      engine,
      "/bin/hello.sh",
      enc.encode("#! /bin/interp.wasm --run\necho hi\n"),
      0o755,
    );
    const viaShebang = await cache.admitExecutable(engine, "/bin/hello.sh", ROOT_CALLER, {
      argv: ["/bin/hello.sh", "arg1"],
    });
    expect(viaShebang.argv).toEqual(["/bin/interp.wasm", "--run", "/bin/hello.sh", "arg1"]);
    expect(runConstModule(viaShebang.module)).toBe(11);
    expect(viaShebang.scriptLease).toBeDefined();
    // Overwrite /bin/hello.sh on disk -> pinned scriptLease still reads original checked bytes!
    await writeFile(engine, "/bin/hello.sh", enc.encode("#! /bin/interp.wasm\nmutated\n"), 0o644);
    expect(dec.decode(await viaShebang.scriptLease!.readAll())).toBe(
      "#! /bin/interp.wasm --run\necho hi\n",
    );
    await viaShebang.release();

    // adoptExecutable on an unchanged #! script succeeds (compares requested script identity, not interpreter!)
    const shStat = await engine.statPath("/bin/hello.sh", { follow: true, caller: ROOT_CALLER });
    const adoptedSh = await cache.adoptExecutable(engine, "/bin/hello.sh", shStat.version);
    expect(adoptedSh.requestedFileIdentity).toBe(shStat.version.file);
    expect(adoptedSh.requestedContentVersion).toBe(shStat.version.content);
    await adoptedSh.release();

    // 3. Self-referential shebang loop -> ELOOP
    await writeFile(engine, "/bin/loop.sh", enc.encode("#!/bin/loop.sh\n"), 0o755);
    await expectErrno(cache.admitExecutable(engine, "/bin/loop.sh"), Errno.ELOOP);

    // 4. Failed WebAssembly.compile evicts promise immediately (never poisons cache!)
    let failOnce = true;
    const flakyCache = new VfsCompileCache({
      compileModule: async (bytes) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient compile failure");
        }
        return WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>);
      },
    });
    await expect(flakyCache.admitExecutable(engine, "/bin/interp.wasm")).rejects.toThrow(
      "transient compile failure",
    );
    const recovered = await flakyCache.admitExecutable(engine, "/bin/interp.wasm");
    expect(runConstModule(recovered.module)).toBe(11);
    await recovered.release();

    // 5. TOCTOU immunity + /proc/<pid>/exe pinned image lease after overwrite & unlink!
    await writeFile(engine, "/bin/app.wasm", wasmV1, 0o755);
    processTable.createProcess({ pid: 42 });
    const admittedV1 = await cache.admitExecutable(engine, "/bin/app.wasm");
    const execRes = await execProcessImage(processTable, 42, admittedV1, { comm: "app" });

    // Rename /bin/app.wasm -> /bin/app-moved.wasm -> /proc/42/exe readlink reflects live rename!
    const binDir = await engine.openRoot("/bin");
    await binDir.rename("app.wasm", "app-moved.wasm");
    expect(dec.decode(await engine.readlinkPath("/proc/42/exe", ROOT_CALLER))).toBe(
      "/bin/app-moved.wasm",
    );

    // Now overwrite old path AND unlink /bin/app-moved.wasm while pid 42 is running!
    await writeFile(engine, "/bin/app.wasm", wasmV2, 0o755);
    await binDir.unlink("app-moved.wasm");
    await binDir.close();

    // readlink now reports " (deleted)" per §11.2, while open("/proc/42/exe") STILL serves v1!
    expect(dec.decode(await engine.readlinkPath("/proc/42/exe", ROOT_CALLER))).toBe(
      "/bin/app.wasm (deleted)",
    );
    expect(await execRes.binding.admitted.lease.readAll()).toEqual(wasmV1);
    const procExeFile = await engine.openPath("/proc/42/exe", { access: "read" }, ROOT_CALLER);
    try {
      const buf = new Uint8Array(wasmV1.byteLength + 16);
      const n = await procExeFile.read(buf);
      expect(new Uint8Array(buf.subarray(0, n))).toEqual(wasmV1);
    } finally {
      await procExeFile.close();
    }

    await processTable.exitAll();
    expect(execRes.binding.isReleased).toBe(true);
    // After exit, /proc/42/exe rejects with ENOENT (never resurrects released lease!)
    await expectErrno(
      engine.openPath("/proc/42/exe", { access: "read" }, ROOT_CALLER),
      Errno.ENOENT,
    );
  });

  test("§11.3 waffle:resources generation-relative preopen survives uninstall across fork, confines symlink escapes, and releases on exit", async () => {
    const engine = new VfsEngine();
    const processTable = new KernelProcessTable(engine);
    const devfs = new DevfsDriver({ hooks: processTable.createDevfsHooks() });
    const procfs = new ProcfsDriver(processTable.createProcfsHooks());
    await engine.mountDefaultEphemeral({ devfs, procfs });

    const root = await engine.openRoot("/");
    await root.mkdir("etc", { mode: 0o755 });
    await root.mkdir("pkg", { mode: 0o755 });
    await root.mkdir("pkg/gen-1", { mode: 0o755 });
    await root.mkdir("pkg/gen-1/assets", { mode: 0o755 });
    await root.mkdir("pkg/gen-2", { mode: 0o755 });
    await root.mkdir("pkg/gen-2/assets", { mode: 0o755 });
    await root.symlink("/etc/secret", "pkg/gen-1/escape");
    await root.symlink("/pkg/gen-1", "pkg/active");
    await root.close();

    await writeFile(engine, "/etc/secret", enc.encode("TOP-SECRET"), 0o600);
    await writeFile(engine, "/pkg/gen-1/app.wasm", makeConstWasm(1), 0o755);
    await writeFile(engine, "/pkg/gen-1/assets/theme.txt", enc.encode("v1-theme"), 0o644);
    await writeFile(engine, "/pkg/gen-2/app.wasm", makeConstWasm(2), 0o755);
    await writeFile(engine, "/pkg/gen-2/assets/theme.txt", enc.encode("v2-theme"), 0o644);

    const cache = new VfsCompileCache();
    const parent = processTable.createProcess({ pid: 100 });
    const cloexecFile = await engine.openPath("/etc/secret", { access: "read" }, ROOT_CALLER);
    const cloexecFd = parent.fds.install(new CanonicalOfd({ kind: "vfs", file: cloexecFile }), {
      cloexec: true,
    });

    const admitted = await cache.admitExecutable(engine, "/pkg/active/app.wasm", ROOT_CALLER, {
      resourceRootPath: "/pkg/active",
    });
    // Cross-generation mismatch (exe in gen-1, resourceRootPath gen-2) fails with ESTALE!
    await expectErrno(
      cache.admitExecutable(engine, "/pkg/gen-1/app.wasm", ROOT_CALLER, {
        resourceRootPath: "/pkg/gen-2",
      }),
      Errno.ESTALE,
    );

    const execRes = await execProcessImage(processTable, 100, admitted, { comm: "pkg-app" });
    expect(execRes.resourceFd).toBeDefined();
    expect(execRes.env[WAFFLE_RESOURCE_FD_ENV]).toBe(String(execRes.resourceFd));
    // exec closed FD_CLOEXEC descriptor!
    expect(parent.fds.get(cloexecFd)).toBeUndefined();

    // Fork child 101 -> retains BOTH image binding AND waffle:resources FD!
    // Binding refCount = 3 (pid 100 + pid 101 + waffle:resources dir_cap OFD)
    await processTable.forkProcess(100, 101);
    expect(execRes.binding.refCount).toBe(3);

    // Attach real SAB transport (VfsKernelDispatcher + VfsGuestClient) to pid 100!
    const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
    const lane = supervisor.admitLane();
    const mc = new MessageChannel();
    const caller100: CallerContext = { pid: 100, uid: 0, gid: 0, umask: 0o022 };
    dispatcher.attachLane(lane.view, mc.port1, { caller: caller100 });
    const guest = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: mc.port2,
      ownerEpoch: 1,
      caller: caller100,
    });

    try {
      const parentResRoot = resolveProcessResourceRoot(processTable, 100, execRes.resourceFd!);
      const childResRoot = resolveProcessResourceRoot(processTable, 101, execRes.resourceFd!);
      // ReadOnlyResourceRoot exposes ZERO mutating methods!
      expect("unlink" in parentResRoot).toBe(false);
      expect("chmod" in parentResRoot).toBe(false);
      expect("open" in parentResRoot).toBe(false);

      // Activate gen-2 AND open an asset via guest SAB transport OPENAT / READDIR_FD!
      const pkgRoot = await engine.openRoot("/pkg");
      await pkgRoot.unlink("active");
      await pkgRoot.symlink("/pkg/gen-2", "active");

      const entries = await guest.readdirFd(execRes.resourceFd!, "assets");
      expect(entries.map((e) => dec.decode(e.name))).toEqual(["theme.txt"]);

      const assetFd = await guest.openAt(execRes.resourceFd!, "assets/theme.txt", {
        access: "read",
      });
      // Read-only preopen rejects write/create via OPENAT -> EROFS, and symlink escape -> ENOENT!
      await expectErrno(
        guest.openAt(execRes.resourceFd!, "assets/theme.txt", { access: "write" }),
        Errno.EROFS,
      );
      await expectErrno(
        guest.openAt(execRes.resourceFd!, "escape", { access: "read" }),
        Errno.ENOENT,
      );
      await expectErrno(parentResRoot.openReadOnly("escape"), Errno.ENOENT);

      // Both parent and child read "v1-theme" from pinned generation even though /pkg/active points to gen-2!
      for (const cap of [parentResRoot, childResRoot]) {
        const f = await cap.openReadOnly("assets/theme.txt");
        const buf = new Uint8Array(16);
        const n = await f.read(buf);
        expect(dec.decode(buf.subarray(0, n))).toBe("v1-theme");
        await f.close();
      }

      // REAL UNINSTALL of gen-1 from `/pkg`: unlink all files and rmdir gen-1 completely!
      await pkgRoot.unlink("gen-1/app.wasm");
      await pkgRoot.unlink("gen-1/escape");
      await pkgRoot.unlink("gen-1/assets/theme.txt");
      await pkgRoot.rmdir("gen-1/assets");
      await pkgRoot.rmdir("gen-1");
      await expectErrno(
        engine.statPath("/pkg/gen-1", { follow: true, caller: ROOT_CALLER }),
        Errno.ENOENT,
      );

      // Already-opened guest asset FD + /proc/100/exe STILL read gen-1 bytes cleanly after uninstall!
      const guestBuf = new Uint8Array(16);
      const guestN = await guest.read(assetFd, guestBuf);
      expect(dec.decode(guestBuf.subarray(0, guestN))).toBe("v1-theme");
      await guest.closeFd(assetFd);

      // Ordinary absolute path `/pkg/active/assets/theme.txt` resolves through active gen-2!
      const absFile = await engine.openPath(
        "/pkg/active/assets/theme.txt",
        { access: "read" },
        ROOT_CALLER,
      );
      const absBuf = new Uint8Array(16);
      const absN = await absFile.read(absBuf);
      expect(dec.decode(absBuf.subarray(0, absN))).toBe("v2-theme");
      await absFile.close();

      // Parent exits -> binding stays alive for child (+ waffle:resources OFD); child exits -> fully released!
      await processTable.exitProcess(100);
      expect(execRes.binding.refCount).toBe(2);
      expect(execRes.binding.isReleased).toBe(false);

      const childBytes = await readRevisionRange(
        execRes.binding.exeLease.driver,
        execRes.binding.exeLease.revision,
        0n,
        64,
      );
      expect(childBytes).toEqual(makeConstWasm(1));

      await processTable.exitProcess(101);
      expect(execRes.binding.isReleased).toBe(true);
      await pkgRoot.close();
    } finally {
      guest.close();
      mc.port1.close();
      mc.port2.close();
      await dispatcher.close();
      supervisor.releaseLane(lane.view.laneId);
    }
  });

  test("§11.4 Mapping profile & KernelMemfd: coherent memfd mmap/seals/SCM_RIGHTS attenuation vs explicit diskfs MAP_SHARED contract", async () => {
    const engine = new VfsEngine();
    const backing = new FaultingMemoryDisk();
    const disk = await DiskfsDriver.open(backing, {
      formatIfEmpty: true,
      volumeId: "vol-map-test",
    });
    await engine.mount({ at: "/", driver: disk });

    try {
      const processTable = new KernelProcessTable(engine);
      const procA = processTable.createProcess({ pid: 200 });
      const procB = processTable.createProcess({ pid: 201 });

      // 1. KernelMemfd (ArrayBuffer): coherent writable MAP_SHARED, genuine .transfer() detachment on unmap, and seals!
      const memfd = new KernelMemfd({
        name: "wl-shm",
        initialBytes: 16,
        maxBytes: 4096,
        shared: false,
      });
      const memfdOfd = new CanonicalOfd({ kind: "memfd", memfd }, { label: "memfd:wl-shm" });
      const mfd = procA.fds.install(memfdOfd);

      memfd.write(enc.encode("hello-shm!"), 0n);
      const sharedMap = await mapProcessDescriptor(procA.fds.require(mfd), {
        offset: 0n,
        length: 10,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.SHARED,
      });
      expect(sharedMap.kind).toBe("memfd-shared");
      expect(dec.decode(sharedMap.view)).toBe("hello-shm!");

      // Mutate through mapped view -> immediately visible through ordinary memfd.read()!
      sharedMap.view[0] = 0x48; // 'H'
      const checkBuf = new Uint8Array(10);
      expect(memfd.read(checkBuf, 0n)).toBe(10);
      expect(dec.decode(checkBuf)).toBe("Hello-shm!");

      // MAP_PRIVATE snapshot does NOT alias shared memfd mutations
      const privMap = await mapProcessDescriptor(procA.fds.require(mfd), {
        offset: 0n,
        length: 10,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.PRIVATE,
      });
      privMap.view[0] = 0x58; // 'X'
      expect(memfd.read(checkBuf, 0n)).toBe(10);
      expect(dec.decode(checkBuf)).toBe("Hello-shm!");
      privMap.unmap();

      // F_SEAL_WRITE fails EBUSY while writable shared map is active
      expect(() => memfd.addSeals(MemfdSeal.WRITE)).toThrow(VfsErrnoError);
      try {
        memfd.addSeals(MemfdSeal.WRITE);
      } catch (err) {
        expect((err as VfsErrnoError).errno).toBe(Errno.EBUSY);
      }

      // Transfer memfd with attenuated read-only rights via SCM_RIGHTS to procB
      const roDup = procA.fds.dup(mfd);
      procA.fds.attenuateRights(roDup, FD_RIGHT_READ | FD_RIGHT_STAT);
      const [sockA, sockB] = processTable.sockets.createSocketPair("stream");
      const exported = procA.fds.exportAncillary([roDup]);
      await sockA.sendMsg(enc.encode("shm"), exported);
      const received = await sockB.recvMsg(16);
      const [recvMfd] = await procB.fds.importAncillary(received.ancillary);
      // Receiver CANNOT create writable MAP_SHARED (EACCES) or unprotected read-only MAP_SHARED (ENOTSUP),
      // while MAP_PRIVATE snapshot succeeds!
      await expectErrno(
        mapProcessDescriptor(procB.fds.require(recvMfd!), {
          offset: 0n,
          length: 10,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.EACCES,
      );
      await expectErrno(
        mapProcessDescriptor(procB.fds.require(recvMfd!), {
          offset: 0n,
          length: 10,
          prot: MappingProt.READ,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );
      const roPriv = await mapProcessDescriptor(procB.fds.require(recvMfd!), {
        offset: 0n,
        length: 10,
        prot: MappingProt.READ,
        flags: MappingFlags.PRIVATE,
      });
      expect(dec.decode(roPriv.view)).toBe("Hello-shm!");
      roPriv.unmap();
      await sockA.close();
      await sockB.close();

      // Unmap writable ArrayBuffer sharedMap -> backing view is genuinely detached (.transfer()) so
      // writing through the stale view CANNOT bypass F_SEAL_WRITE!
      sharedMap.unmap();
      expect(sharedMap.view.byteLength).toBe(0);
      expect(
        memfd.addSeals(MemfdSeal.WRITE | MemfdSeal.SHRINK | MemfdSeal.GROW | MemfdSeal.SEAL),
      ).toBe(MemfdSeal.WRITE | MemfdSeal.SHRINK | MemfdSeal.GROW | MemfdSeal.SEAL);
      sharedMap.view[0] = 0x21; // no-op on detached view
      expect(memfd.read(checkBuf, 0n)).toBe(10);
      expect(dec.decode(checkBuf)).toBe("Hello-shm!");
      expect(() => memfd.write(enc.encode("nope"), 0n)).toThrow(VfsErrnoError);
      await expectErrno(
        mapProcessDescriptor(procA.fds.require(mfd), {
          offset: 0n,
          length: 10,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.EPERM,
      );

      // SharedArrayBuffer memfd: F_SEAL_WRITE returns EBUSY after a writable SAB view was exposed (cannot detach SAB in JS)
      const sabMemfd = new KernelMemfd({ name: "sab-shm", initialBytes: 8, shared: true });
      const sabMap = sabMemfd.map({
        offset: 0n,
        length: 8,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.SHARED,
      });
      sabMap.unmap();
      expect(() => sabMemfd.addSeals(MemfdSeal.WRITE)).toThrow(VfsErrnoError);

      // 2. diskfs & tmpfs explicit §11.4 mapping contract:
      //    - MAP_PRIVATE: retained revision snapshot copy succeeds
      //    - ALL MAP_SHARED (writable and read-only, even sealed): explicit ENOTSUP
      await writeFile(engine, "/asset.bin", enc.encode("immutable-data"), 0o644);
      const fileHandle = await engine.openPath("/asset.bin", { access: "readwrite" }, ROOT_CALLER);
      const fileFd = procA.fds.install(new CanonicalOfd({ kind: "vfs", file: fileHandle }));

      const diskPriv = await mapProcessDescriptor(procA.fds.require(fileFd), {
        offset: 0n,
        length: 14,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.PRIVATE,
      });
      expect(diskPriv.kind).toBe("private-snapshot");
      expect(dec.decode(diskPriv.view)).toBe("immutable-data");
      diskPriv.unmap();

      await expectErrno(
        mapProcessDescriptor(procA.fds.require(fileFd), {
          offset: 0n,
          length: 14,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );
      await expectErrno(
        mapProcessDescriptor(procA.fds.require(fileFd), {
          offset: 0n,
          length: 14,
          prot: MappingProt.READ,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );

      // Even when inodeSealed on tmpfs, read-only and writable MAP_SHARED remain ENOTSUP!
      const tmpfs = new TmpfsDriver({ budget: engine.tmpfsBudget });
      await engine.mount({ at: "/sealed", driver: tmpfs, createMountPoint: true });
      await writeFile(engine, "/sealed/asset.bin", enc.encode("immutable-data"), 0o644);
      const sealedHandle = await engine.openPath(
        "/sealed/asset.bin",
        { access: "readwrite" },
        ROOT_CALLER,
      );
      const sealedFd = procA.fds.install(new CanonicalOfd({ kind: "vfs", file: sealedHandle }));
      tmpfs.sealInode(sealedHandle.inode);
      await expectErrno(
        mapProcessDescriptor(procA.fds.require(sealedFd), {
          offset: 0n,
          length: 14,
          prot: MappingProt.READ,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );
      await expectErrno(
        mapProcessDescriptor(procA.fds.require(sealedFd), {
          offset: 0n,
          length: 14,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );

      await processTable.exitAll();
    } finally {
      await disk.release();
    }
  });

  test("Round 2 exec atomicity: EMFILE leaves old image/FDs untouched, and reused FD slot is not closed by next exec", async () => {
    const engine = new VfsEngine();
    const processTable = new KernelProcessTable(engine);
    const procfs = new ProcfsDriver(processTable.createProcfsHooks());
    await engine.mountDefaultEphemeral({ procfs });

    const root = await engine.openRoot("/");
    await root.mkdir("pkg", { mode: 0o755 });
    await root.mkdir("pkg/g1", { mode: 0o755 });
    await root.mkdir("pkg/g2", { mode: 0o755 });
    await root.close();
    await writeFile(engine, "/pkg/g1/app.wasm", makeConstWasm(1), 0o755);
    await writeFile(engine, "/pkg/g2/app.wasm", makeConstWasm(2), 0o755);
    await writeFile(engine, "/keep.txt", enc.encode("keep-me"), 0o644);

    const cache = new VfsCompileCache();
    const proc = processTable.createProcess({ pid: 300 });
    const a1 = await cache.admitExecutable(engine, "/pkg/g1/app.wasm", ROOT_CALLER, {
      resourceRootPath: "/pkg/g1",
    });
    const r1 = await execProcessImage(processTable, 300, a1, { comm: "v1" });
    const oldResFd = r1.resourceFd!;

    // Close the old waffle:resources FD and reuse that EXACT FD slot for a non-CLOEXEC file!
    await proc.fds.close(oldResFd);
    const keepFile = await engine.openPath("/keep.txt", { access: "read" }, ROOT_CALLER);
    const reusedFd = await proc.fds.installAt(
      oldResFd,
      new CanonicalOfd({ kind: "vfs", file: keepFile }),
      {
        cloexec: false,
      },
    );
    expect(reusedFd).toBe(oldResFd);

    // Next exec must NOT close the unrelated non-CLOEXEC descriptor at oldResFd!
    const a2 = await cache.admitExecutable(engine, "/pkg/g2/app.wasm", ROOT_CALLER, {
      resourceRootPath: "/pkg/g2",
    });
    const r2 = await execProcessImage(processTable, 300, a2, { comm: "v2" });
    expect(proc.fds.get(oldResFd)).toBeDefined();
    expect(r2.resourceFd).not.toBe(oldResFd);

    // Fill the FD table completely with non-CLOEXEC descriptors + a CLOEXEC probe?
    // Wait: keep 0 CLOEXEC FDs and fill all remaining slots so exec with a new resourceRoot hits EMFILE!
    // (Note: r2's resourceOfd would be freed on exec, so dup r2's resourceOfd or fill to max with keepFile
    // AFTER closing r2.resourceFd so post-exec table has 4096 FDs!)
    await proc.fds.close(r2.resourceFd!);
    while (proc.fds.size < MAX_OPEN_FDS_PER_PROCESS) {
      proc.fds.dup(oldResFd, { cloexec: false });
    }
    const genBefore = proc.generation;
    const a3 = await cache.admitExecutable(engine, "/pkg/g1/app.wasm", ROOT_CALLER, {
      resourceRootPath: "/pkg/g1",
    });
    await expectErrno(execProcessImage(processTable, 300, a3, { comm: "v3" }), Errno.EMFILE);
    // Process state, generation, imageBinding, and FDs MUST be 100% untouched after failed exec!
    expect(proc.comm).toBe("v2");
    expect(proc.generation).toBe(genBefore);
    expect(proc.imageBinding).toBe(r2.binding);
    expect(r2.binding.isReleased).toBe(false);
    expect(proc.fds.size).toBe(MAX_OPEN_FDS_PER_PROCESS);

    await processTable.exitAll();
  });

  test("Round 3 regressions: diskfs replaceContent digest, unopened asset OPENAT/READDIR_FD after unpublishTree, O_DIRECTORY, pagination, exit race, shebang/root leak, /proc/exe chmod, memfd shrink", async () => {
    const disk = new FaultingMemoryDisk();
    const driver = await DiskfsDriver.open(disk, {
      volumeId: "p3-r3-vol",
      formatIfEmpty: true,
    });
    const engine = new VfsEngine();
    const processTable = new KernelProcessTable(engine);
    const procfs = new ProcfsDriver(processTable.createProcfsHooks());
    await engine.mountDefaultEphemeral({ procfs });
    await engine.mount({ at: "/ws", driver, createMountPoint: true });

    const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
    const lane = supervisor.admitLane();
    const mc = new MessageChannel();

    try {
      const wsRoot = await engine.openRoot("/ws");
      // 1. diskfs replaceContent updates verifiedDigest in the same transaction!
      const stage1 = await driver.openFileStage({ mode: 0o755 });
      await driver.appendFileStage(stage1, makeConstWasm(11));
      await driver.commitFileStage(stage1, driver.rootInode, enc.encode("app.wasm"), {
        exclusive: true,
      });
      const cache = new VfsCompileCache();
      const firstAdmit = await cache.admitExecutable(engine, "/ws/app.wasm", ROOT_CALLER);
      expect(runConstModule(firstAdmit.module)).toBe(11);
      await firstAdmit.release();

      const stage2 = await driver.openFileStage({ mode: 0o755 });
      await driver.appendFileStage(stage2, makeConstWasm(59));
      await driver.replaceContentFromStage(stage2, driver.rootInode, enc.encode("app.wasm"), {
        durable: true,
        opId: "replace-app-v2",
      });
      const secondAdmit = await cache.admitExecutable(engine, "/ws/app.wasm", ROOT_CALLER);
      expect(secondAdmit.compileCacheHit).toBe(false);
      expect(runConstModule(secondAdmit.module)).toBe(59);
      await secondAdmit.release();

      // 2. Publish a sealed generation tree with > 300 files + an UNOPENED asset,
      //    admit + exec with waffle:resources, then unpublishTree("/ws/gen1") BEFORE opening!
      const genStage = new TmpfsDriver({ budget: engine.tmpfsBudget });
      const binDir = (
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: genStage.rootInode,
          name: enc.encode("bin"),
          nodeKind: "directory",
          mode: 0o755,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!;
      const appIno = (
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: binDir.ino,
          name: enc.encode("tool.wasm"),
          nodeKind: "file",
          mode: 0o755,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!;
      await genStage.apply(ROOT_CALLER, {
        kind: "write",
        inode: appIno.ino,
        offset: 0n,
        bytes: makeConstWasm(7),
        append: false,
      });

      const shareDir = (
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: genStage.rootInode,
          name: enc.encode("share"),
          nodeKind: "directory",
          mode: 0o755,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!;
      const unopenedIno = (
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: shareDir.ino,
          name: enc.encode("unopened.txt"),
          nodeKind: "file",
          mode: 0o644,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!;
      await genStage.apply(ROOT_CALLER, {
        kind: "write",
        inode: unopenedIno.ino,
        offset: 0n,
        bytes: enc.encode("fresh-after-uninstall"),
        append: false,
      });

      // Add 305 entries in "many/" to verify full READDIR_FD cursor pagination past 256!
      const manyDir = (
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: genStage.rootInode,
          name: enc.encode("many"),
          nodeKind: "directory",
          mode: 0o755,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!;
      for (let i = 0; i < 305; i++) {
        const name = enc.encode(`item-${String(i).padStart(3, "0")}`);
        await genStage.apply(ROOT_CALLER, {
          kind: "create",
          parent: manyDir.ino,
          name,
          nodeKind: "file",
          mode: 0o644,
          uid: 0,
          gid: 0,
          exclusive: true,
        });
      }

      const pubRes = await driver.publishSealedTree(
        driver.rootInode,
        enc.encode("gen1"),
        genStage,
        { exclusive: true, durable: true, opId: "pub-gen1" },
      );

      processTable.createProcess({ pid: 400 });
      const caller400: CallerContext = { pid: 400, uid: 0, gid: 0, umask: 0o022 };
      dispatcher.attachLane(lane.view, mc.port1, { caller: caller400 });
      const guest = new VfsGuestClient({
        laneId: lane.view.laneId,
        sab: lane.view.sab,
        doorbellPort: mc.port2,
        ownerEpoch: 1,
        caller: caller400,
      });

      const admittedGen = await cache.admitExecutable(
        engine,
        "/ws/gen1/bin/tool.wasm",
        ROOT_CALLER,
        { resourceRootPath: "/ws/gen1" },
      );
      const execGen = await execProcessImage(processTable, 400, admittedGen, { comm: "tool" });
      const resFd = execGen.resourceFd!;

      // Uninstall /ws/gen1 BEFORE opening share/unopened.txt or enumerating many/!
      await driver.unpublishSealedTree(driver.rootInode, enc.encode("gen1"), {
        expectEntry: pubRes.entryVersion,
        opId: "unpub-gen1",
      });
      // Namespace lookup is GONE:
      await expectErrno(engine.statPath("/ws/gen1"), Errno.ENOENT);

      // Fresh OPENAT on unopened asset through retained waffle:resources SUCCEEDS!
      const freshFd = await guest.openAt(resFd, "share/unopened.txt", { access: "read" });
      const readBuf = new Uint8Array(64);
      const n = await guest.read(freshFd, readBuf);
      expect(dec.decode(readBuf.subarray(0, n))).toBe("fresh-after-uninstall");
      await guest.closeFd(freshFd);

      // O_DIRECTORY on regular file fails ENOTDIR; on directory succeeds!
      await expectErrno(
        guest.openAt(resFd, "share/unopened.txt", { access: "read", directory: true }),
        Errno.ENOTDIR,
      );
      const dirOpenFd = await guest.openAt(resFd, "share", { access: "read", directory: true });
      await guest.closeFd(dirOpenFd);

      // O_CREAT | O_DIRECTORY on missing path fails ENOTDIR without creating a regular file,
      // and ordinary guest OPEN enforces O_DIRECTORY too!
      await expectErrno(
        engine.openPath(
          "/ws/never-created-dir",
          { access: "read", create: true, directory: true },
          ROOT_CALLER,
        ),
        Errno.ENOTDIR,
      );
      await expectErrno(engine.statPath("/ws/never-created-dir"), Errno.ENOENT);
      await expectErrno(
        guest.open("/ws/app.wasm", { access: "read", directory: true }),
        Errno.ENOTDIR,
      );

      // readdirPage() on tmpfs (which allocates driver cursor handleIds) closes the handle
      // and returns an afterName-only continuation that fetches the remaining pages cleanly!
      const tmpRoot = await engine.openRoot("/tmp");
      await tmpRoot.mkdir("paged", { mode: 0o755 });
      await writeFile(engine, "/tmp/paged/a.txt", enc.encode("a"), 0o644);
      await writeFile(engine, "/tmp/paged/b.txt", enc.encode("b"), 0o644);
      await writeFile(engine, "/tmp/paged/c.txt", enc.encode("c"), 0o644);
      const p1 = await tmpRoot.readdirPage("paged", { pageEntries: 1 });
      expect(p1.done).toBe(false);
      expect(p1.nextCursor).toBeDefined();
      expect(p1.nextCursor!.handleId).toBeUndefined();
      expect(p1.nextCursor!.afterName).toBeDefined();
      const p2 = await tmpRoot.readdirPage("paged", {
        pageEntries: 1,
        afterName: p1.nextCursor!.afterName,
      });
      expect(p2.done).toBe(false);
      expect(p2.nextCursor?.handleId).toBeUndefined();
      const p3 = await tmpRoot.readdirPage("paged", {
        pageEntries: 2,
        afterName: p2.nextCursor!.afterName,
      });
      expect(p3.done).toBe(true);
      expect(p3.nextCursor).toBeUndefined();
      expect(p1.entries.concat(p2.entries, p3.entries).map((e) => dec.decode(e.name))).toEqual([
        "a.txt",
        "b.txt",
        "c.txt",
      ]);
      await tmpRoot.close();

      // READDIR_FD enumerates ALL 305 entries across multiple pages even AFTER uninstall!
      const page1 = await guest.readdirFdPage(resFd, "many", { limit: 100 });
      expect(page1.entries.length).toBe(100);
      expect(page1.hasMore).toBe(true);
      const allMany = await guest.readdirFd(resFd, "many");
      expect(allMany.length).toBe(305);

      // 3. ProcessFdTable reservation rejects commit with ESRCH after exit!
      const raceProc = processTable.createProcess({ pid: 401 });
      const reservedSlot = raceProc.fds.reserveSlot(0);
      await processTable.exitProcess(401);
      const dummyFile = await engine.openPath("/ws/app.wasm", { access: "read" }, ROOT_CALLER);
      const dummyOfd = new CanonicalOfd({ kind: "vfs", file: dummyFile });
      let commitErrno: ErrnoCode | undefined;
      try {
        reservedSlot.commit(dummyOfd);
      } catch (err) {
        commitErrno = (err as VfsErrnoError).errno;
      }
      expect(commitErrno).toBe(Errno.ESRCH);
      expect(raceProc.fds.size).toBe(0);
      await dummyOfd.drop();

      // 4. Failed shebang resolution releases original script lease cleanly (no mount pin leak)!
      const tempMount = new TmpfsDriver({ budget: engine.tmpfsBudget });
      const mounted = await engine.mount({
        at: "/shebang-test",
        driver: tempMount,
        createMountPoint: true,
      });
      await writeFile(
        engine,
        "/shebang-test/bad.sh",
        enc.encode("#!/no/such/interp\necho hi\n"),
        0o755,
      );
      await expectErrno(
        cache.admitExecutable(engine, "/shebang-test/bad.sh", ROOT_CALLER),
        Errno.ENOENT,
      );
      // If the script lease leaked, strict unmount without detach would throw EBUSY!
      await engine.unmount(mounted.id);

      // 5. Invalid executableRelativePath fails EINVAL without leaking pinned resourceRoot!
      const rootLeakMount = new TmpfsDriver({ budget: engine.tmpfsBudget });
      const mounted2 = await engine.mount({
        at: "/root-leak-test",
        driver: rootLeakMount,
        createMountPoint: true,
      });
      await expectErrno(
        cache.admitExecutable(engine, "/root-leak-test/a.wasm", ROOT_CALLER, {
          resourceRootPath: "/root-leak-test",
          executableRelativePath: "bad\0name.wasm",
        }),
        Errno.EINVAL,
      );
      await engine.unmount(mounted2.id);

      // 6. Fresh admission through /proc/<pid>/exe checks LIVE execute permissions!
      await writeFile(engine, "/ws/live-perm.wasm", makeConstWasm(33), 0o755);
      const nonRoot: CallerContext = { pid: 402, uid: 1000, gid: 1000, umask: 0o022 };
      const p402 = processTable.createProcess({ pid: 402 });
      const admitted402 = await cache.admitExecutable(engine, "/ws/live-perm.wasm", nonRoot);
      await execProcessImage(processTable, 402, admitted402, { comm: "live" });
      await wsRoot.chmod("live-perm.wasm", 0o644);
      // Reading /proc/402/exe still reads pinned bytes, but fresh exec admission MUST fail EACCES!
      const procExeFd = await engine.openPath("/proc/402/exe", { access: "read" }, nonRoot);
      const peek = new Uint8Array(8);
      expect(await procExeFd.read(peek, { offset: 0n })).toBe(8);
      await procExeFd.close();
      await expectErrno(cache.admitExecutable(engine, "/proc/402/exe", nonRoot), Errno.EACCES);
      expect(p402.alive).toBe(true);

      // 7. Memfd rejects shrinking while shared view is active, and zeroes regrown tail after unmap!
      const mfd = new KernelMemfd({ name: "shrink-test" });
      mfd.write(enc.encode("0123456789abcdef"), 0n);
      const smap = mfd.map({
        offset: 0n,
        length: 16,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.SHARED,
      });
      expect(() => mfd.truncate(4n)).toThrow(VfsErrnoError);
      smap.unmap();
      mfd.truncate(4n);
      mfd.truncate(16n);
      const checkTail = new Uint8Array(16);
      expect(mfd.read(checkTail, 0n)).toBe(16);
      expect(dec.decode(checkTail.subarray(0, 4))).toBe("0123");
      expect(Array.from(checkTail.subarray(4))).toEqual(Array.from({ length: 12 }, () => 0));
      mfd.close();

      await wsRoot.close();
      await processTable.exitAll();
    } finally {
      dispatcher.detachLane(lane.view.laneId);
      mc.port1.close();
      mc.port2.close();
      await driver.release();
    }
  });
});

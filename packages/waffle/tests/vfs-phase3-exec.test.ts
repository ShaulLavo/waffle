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
  MappingFlags,
  MappingProt,
  MemfdSeal,
  mapProcessDescriptor,
} from "../vfs/kernel/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Build a minimal valid MVP WebAssembly module exporting `run(): i32` returning `val` (0..63). */
function makeConstWasm(val: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d, // \0asm
    0x01,
    0x00,
    0x00,
    0x00, // version 1
    0x01,
    0x05,
    0x01,
    0x60,
    0x00,
    0x01,
    0x7f, // type 0: () -> i32
    0x03,
    0x02,
    0x01,
    0x00, // func 0: type 0
    0x07,
    0x07,
    0x01,
    0x03,
    0x72,
    0x75,
    0x6e,
    0x00,
    0x00, // export "run" -> func 0
    0x0a,
    0x06,
    0x01,
    0x04,
    0x00,
    0x41,
    val & 0x3f,
    0x0b, // body: i32.const val; end
  ]);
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

        // 3. Re-admit same file -> metadata-only compile cache HIT (0 extra compiles!)
        const a2 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot);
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

        // 7. Distinct compile profile (interruptible: true) compiles separately and does not alias
        const a6 = await cache.admitExecutable(engine, "/bin/calc.wasm", nonRoot, {
          profile: { ...DEFAULT_EXECUTABLE_PROFILE, interruptible: true },
        });
        expect(a6.compileCacheHit).toBe(false);
        expect(cache.stats.compileMisses).toBe(3);
        expect(runConstModule(a6.module)).toBe(42);
        await a6.release();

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

    // 2. #! shebang script resolves interpreter Wasm and rewrites argv cleanly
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
    await viaShebang.release();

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

    // Overwrite AND unlink /bin/app.wasm while pid 42 is running!
    await writeFile(engine, "/bin/app.wasm", wasmV2, 0o755);
    const binDir = await engine.openRoot("/bin");
    await binDir.unlink("app.wasm");
    await binDir.close();

    // Both the ExecutableLease and /proc/42/exe STILL serve the original pinned v1 bytes!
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
      resourceRootPath: "/pkg/gen-1",
    });
    const execRes = await execProcessImage(processTable, 100, admitted, { comm: "pkg-app" });
    expect(execRes.resourceFd).toBeDefined();
    expect(execRes.env[WAFFLE_RESOURCE_FD_ENV]).toBe(String(execRes.resourceFd));
    // exec closed FD_CLOEXEC descriptor!
    expect(parent.fds.get(cloexecFd)).toBeUndefined();

    // Fork child 101 -> retains BOTH image binding AND waffle:resources FD!
    // Binding refCount = 3 (pid 100 + pid 101 + waffle:resources dir_cap OFD)
    await processTable.forkProcess(100, 101);
    expect(execRes.binding.refCount).toBe(3);

    // Activate gen-2 and unlink /pkg/gen-1/assets/theme.txt (simulating generation uninstall while open)
    const pkgRoot = await engine.openRoot("/pkg");
    await pkgRoot.unlink("active");
    await pkgRoot.symlink("/pkg/gen-2", "active");
    // Open an asset in gen-1, or check directory capability confinement & symlink rebase:
    const parentResRoot = resolveProcessResourceRoot(processTable, 100, execRes.resourceFd!);
    const childResRoot = resolveProcessResourceRoot(processTable, 101, execRes.resourceFd!);

    // 1. Symlink escape `/etc/secret` inside waffle:resources is rebased inside `/pkg/gen-1` -> ENOENT!
    await expectErrno(parentResRoot.open("escape", { access: "read" }), Errno.ENOENT);

    // 2. Both parent and child read "v1-theme" from pinned generation even though /pkg/active points to gen-2!
    for (const cap of [parentResRoot, childResRoot]) {
      const f = await cap.open("assets/theme.txt", { access: "read" });
      const buf = new Uint8Array(16);
      const n = await f.read(buf);
      expect(dec.decode(buf.subarray(0, n))).toBe("v1-theme");
      await f.close();
    }

    // 3. Meanwhile ordinary absolute path `/pkg/active/assets/theme.txt` resolves through active gen-2!
    const absFile = await engine.openPath(
      "/pkg/active/assets/theme.txt",
      { access: "read" },
      ROOT_CALLER,
    );
    const absBuf = new Uint8Array(16);
    const absN = await absFile.read(absBuf);
    expect(dec.decode(absBuf.subarray(0, absN))).toBe("v2-theme");
    await absFile.close();

    // 4. Parent exits -> binding stays alive for child (+ waffle:resources OFD); child exits -> fully released!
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

      // 1. KernelMemfd: coherent read/write/MAP_SHARED, isolated MAP_PRIVATE, and seal enforcement
      const memfd = new KernelMemfd({
        name: "wl-shm",
        initialBytes: 16,
        maxBytes: 4096,
        shared: true,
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

      // F_SEAL_WRITE fails EBUSY while writable shared map is active, succeeds right after unmap()!
      expect(() => memfd.addSeals(MemfdSeal.WRITE)).toThrow(VfsErrnoError);
      try {
        memfd.addSeals(MemfdSeal.WRITE);
      } catch (err) {
        expect((err as VfsErrnoError).errno).toBe(Errno.EBUSY);
      }

      // Transfer memfd with attenuated read-only rights via SCM_RIGHTS to procB before sealing!
      const roDup = procA.fds.dup(mfd);
      procA.fds.attenuateRights(roDup, FD_RIGHT_READ | FD_RIGHT_STAT);
      const [sockA, sockB] = processTable.sockets.createSocketPair("stream");
      const exported = procA.fds.exportAncillary([roDup]);
      await sockA.sendMsg(enc.encode("shm"), exported);
      const received = await sockB.recvMsg(16);
      const [recvMfd] = await procB.fds.importAncillary(received.ancillary, {
        caller: procB.caller,
      });
      // Receiver CANNOT create writable MAP_SHARED due to attenuated rights!
      await expectErrno(
        mapProcessDescriptor(procB.fds.require(recvMfd!), {
          offset: 0n,
          length: 10,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.EACCES,
      );
      // Receiver CAN read-only map the exact same coherent bytes!
      const roMap = await mapProcessDescriptor(procB.fds.require(recvMfd!), {
        offset: 0n,
        length: 10,
        prot: MappingProt.READ,
        flags: MappingFlags.SHARED,
      });
      expect(dec.decode(roMap.view)).toBe("Hello-shm!");
      roMap.unmap();
      await sockA.close();
      await sockB.close();

      // Now unmap writable sharedMap -> F_SEAL_WRITE + F_SEAL_SEAL succeed and freeze writes/seals!
      sharedMap.unmap();
      expect(
        memfd.addSeals(MemfdSeal.WRITE | MemfdSeal.SHRINK | MemfdSeal.GROW | MemfdSeal.SEAL),
      ).toBe(MemfdSeal.WRITE | MemfdSeal.SHRINK | MemfdSeal.GROW | MemfdSeal.SEAL);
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

      // 2. diskfs explicit §11.4 mapping contract:
      //    - MAP_PRIVATE: retained snapshot copy succeeds
      //    - writable MAP_SHARED: explicit ENOTSUP (never delayed copyback!)
      //    - read-only MAP_SHARED: ENOTSUP when unsealed, succeeds ONLY after inode seal!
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

      // Seal a tmpfs inode -> unsealed read-only MAP_SHARED fails ENOTSUP, sealed read-only MAP_SHARED succeeds!
      const tmpfs = new TmpfsDriver({ budget: engine.tmpfsBudget });
      await engine.mount({ at: "/sealed", driver: tmpfs, createMountPoint: true });
      await writeFile(engine, "/sealed/asset.bin", enc.encode("immutable-data"), 0o644);
      const sealedHandle = await engine.openPath(
        "/sealed/asset.bin",
        { access: "readwrite" },
        ROOT_CALLER,
      );
      const sealedFd = procA.fds.install(new CanonicalOfd({ kind: "vfs", file: sealedHandle }));
      await expectErrno(
        mapProcessDescriptor(procA.fds.require(sealedFd), {
          offset: 0n,
          length: 14,
          prot: MappingProt.READ,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );
      tmpfs.sealInode(sealedHandle.inode);
      const sealedMap = await mapProcessDescriptor(procA.fds.require(sealedFd), {
        offset: 0n,
        length: 14,
        prot: MappingProt.READ,
        flags: MappingFlags.SHARED,
      });
      expect(sealedMap.kind).toBe("sealed-readonly");
      expect(dec.decode(sealedMap.view)).toBe("immutable-data");
      sealedMap.unmap();
      // Even when inodeSealed, writable MAP_SHARED remains explicitly ENOTSUP!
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
});

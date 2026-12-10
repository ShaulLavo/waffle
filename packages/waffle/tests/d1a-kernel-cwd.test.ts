import { afterEach, describe, expect, test } from "bun:test";
import { createRuntime } from "../index.js";
import { DescriptorTable } from "../core/descriptors.js";
import { Wasi } from "../core/wasi.js";
import { installLibcProfile } from "../core/wasi/libc-profile.js";
import { WASI_AT_FDCWD } from "../core/wasi/constants.js";
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_OPEN,
  RIGHTS_ALL,
} from "../core/rights.js";
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js";
import { OwnerRequestLane } from "../proc/owner/lane.js";
import { encodeOwnerForkExec, writeOwnerForkReserveFixed } from "../proc/owner/request-codec.js";
import type { ExecutableRegistry } from "../proc/registry.js";
import { buildWasmFixture } from "./fixtures/s2a2-harness.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import type { VfsConnection } from "../vfs/runtime-bridge.js";
import { Errno } from "../vfs/errno.js";
import { VfsEngine } from "../vfs/engine.js";
import { KernelProcessTable } from "../vfs/kernel/process-table.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import {
  LANE_TOTAL_BYTES,
  OpenFlagBit,
  StatFlagBit,
  VfsOpcode,
  WORD_OWNER_EPOCH,
} from "../vfs/transport/lane-layout.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";
import { SpawnHost } from "../vfs/worker/spawn-host.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { inProcessOwner } from "./owner-page-helpers.js";
import { ownerVfsFixture } from "./owner-spawn-vfs-fixture.js";
import { TestVfs } from "./vfs-test-fs.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

useGlobalWorkerRestore(afterEach);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ROOT_CALLER = { uid: 1000, gid: 1000, groups: [], contextKey: 1, umask: 0o022 };

const O_CREAT = 1;
const O_DIRECTORY = 2;
const FOLLOW = 1;
const PATH_PTR = 1024;
const OUT_PTR = 2048;
const BUF_PTR = 4096;
const STAT_PTR = 8192;

const READONLY_DIR_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_READDIR |
  RIGHT_FD_SEEK |
  RIGHT_FD_TELL |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_PATH_FILESTAT_GET |
  RIGHT_PATH_OPEN;

const profileModule = guestModule("runtime_fs", [
  { name: "chdir", parameters: ["i32", "i32"] },
  { name: "fchdir", parameters: ["i32"] },
  { name: "getcwd", parameters: ["i32", "i32", "i32"] },
  { name: "path_access", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_realpath", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
]);

const preview1Module = guestModule("wasi_snapshot_preview1", [
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_close", parameters: ["i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
]);

function createWasiCwdHarness(
  options: { readonly preopens?: Record<string, string>; readonly rootRights?: bigint } = {},
) {
  const fs = new TestVfs();
  cleanups.push(() => fs.close());
  const host = createPathOpenHost(fs, options.preopens ?? { "/": "/" });
  cleanups.push(() => host.wasi.descriptors.dispose());
  if (options.rootRights !== undefined) {
    const root = host.wasi.descriptors.rootPreopen();
    if (!root) throw new Error("expected root preopen");
    root.rightsBase &= options.rootRights;
    root.rightsInheriting &= options.rootRights;
  }
  installLibcProfile(host.wasi);
  const profile = new WebAssembly.Instance(profileModule, host.wasi.imports(profileModule));
  const preview1 = new WebAssembly.Instance(preview1Module, host.wasi.imports(preview1Module));
  const fsCall = (name: string) => guestFunction(profile, name);
  const p1Call = (name: string) => guestFunction(preview1, name);
  const view = () => new DataView(host.memory.buffer);
  const writePath = (value: string) => {
    const bytes = encoder.encode(value);
    new Uint8Array(host.memory.buffer).set(bytes, PATH_PTR);
    return bytes.length;
  };
  const chdir = (path: string) => fsCall("chdir")(PATH_PTR, writePath(path));
  const fchdir = (fd: number) => fsCall("fchdir")(fd);
  const getcwd = (capacity = 256, bufPtr = BUF_PTR, usedPtr = OUT_PTR) => {
    const errno = fsCall("getcwd")(bufPtr, capacity, usedPtr);
    const used = view().getUint32(usedPtr, true);
    const value =
      errno === 0 ? decoder.decode(new Uint8Array(host.memory.buffer, bufPtr, used)) : "";
    return { errno, used, value };
  };
  const openAt = (
    dirfd: number,
    path: string,
    oflags = 0,
    rightsBase = RIGHTS_ALL,
    rightsInheriting = RIGHTS_ALL,
  ) => {
    const errno = p1Call("path_open")(
      dirfd,
      FOLLOW,
      PATH_PTR,
      writePath(path),
      oflags,
      rightsBase,
      rightsInheriting,
      0,
      OUT_PTR,
    );
    return { errno, fd: errno === 0 ? view().getUint32(OUT_PTR, true) : -1 };
  };
  return { fs, host, fsCall, p1Call, view, writePath, chdir, fchdir, getcwd, openAt };
}

async function createKernelHarness() {
  const budget = new TmpfsBudget(32 * 1024 * 1024);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  await engine.mount({
    at: "/",
    driver: new TmpfsDriver({
      volumeId: "d1a-cwd-test",
      budget,
      rootMode: 0o755,
      uid: 1000,
      gid: 1000,
    }),
    type: "tmpfs",
  });
  const supervisor = new LaneSupervisor();
  const processTable = new KernelProcessTable(engine);
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const spawnHost = new SpawnHost({ supervisor, dispatcher, processTable });
  cleanups.push(() => dispatcher.close());

  function attachGuest(laneId: number, context: number): VfsGuestClient {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1);
    const ch = new MessageChannel();
    const admitted = supervisor.registerExternalLane(laneId, sab);
    dispatcher.attachLane(admitted.view, ch.port1, {
      caller: { ...ROOT_CALLER, contextKey: context },
    });
    const client = new VfsGuestClient({
      laneId,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: 1,
      caller: { ...ROOT_CALLER, contextKey: context },
    });
    cleanups.push(() => client.close());
    return client;
  }

  return { engine, supervisor, processTable, dispatcher, spawnHost, attachGuest };
}

describe("D1a-4 kernel cwd, FCHDIR, AT_FDCWD, and WASI I9 invariants", () => {
  test("kernel FCHDIR and AT_FDCWD (-1) resolve relative operations and reject O_EMPTY_PATH", async () => {
    const { attachGuest } = await createKernelHarness();
    const client = attachGuest(1, 101);

    await client.mkdir("/work", 0o755);
    await client.mkdir("/work/sub", 0o755);
    await client.chdir("/work/sub");
    expect(decoder.decode(await client.getcwd())).toBe("/work/sub");

    // Relative async client ops go through canonical *_AT opcodes with dirFd = -1n (AT_FDCWD).
    const fileFd = await client.open("hello.txt", {
      access: "readwrite",
      create: true,
      mode: 0o644,
    });
    await client.writev(fileFd, [encoder.encode("hello world")], 0n);
    await client.closeFd(fileFd);
    expect((await client.stat("hello.txt")).size).toBe(11n);

    await client.symlink("hello.txt", "sym.txt");
    expect(decoder.decode(await client.readlink("sym.txt"))).toBe("hello.txt");

    // Open /work as dir fd, fchdir back to it, and verify getcwd + relative lookup.
    const workDirFd = await client.open("/work", { access: "read", directory: true });
    await client.fchdir(workDirFd);
    expect(decoder.decode(await client.getcwd())).toBe("/work");
    expect((await client.stat("sub/hello.txt")).size).toBe(11n);
    await client.closeFd(workDirFd);

    // Sync raw AT_FDCWD (-1n) checks on TestVfs: O_EMPTY_PATH -> EBADF, BIND/CONNECT_SOCKET_AT work.
    const fs = new TestVfs();
    cleanups.push(() => fs.close());
    fs.mkdirp("/sockdir");
    expect(fs.chdir("/sockdir")).toBe(0);
    const emptyPathReply = fs.client.invokeSync(
      VfsOpcode.OPENAT,
      OpenFlagBit.READ | OpenFlagBit.EMPTY_PATH,
      -1n,
      0n,
      0n,
    );
    expect(emptyPathReply.errno).toBe(Errno.EBADF);
    const bindReply = fs.client.invokeSync(
      VfsOpcode.BIND_SOCKET_AT,
      StatFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      encoder.encode("sock"),
    );
    expect(bindReply.errno).toBe(0);
    const connReply = fs.client.invokeSync(
      VfsOpcode.CONNECT_SOCKET_AT,
      StatFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      encoder.encode("sock"),
    );
    expect(connReply.errno).toBe(0);
    expect(connReply.res).toBe(bindReply.res);
  });

  test("I9: WASI runtime_fs chdir/fchdir/getcwd stay inode-pinned across directory rename", () => {
    const h = createWasiCwdHarness();
    h.fs.writeFile("/a/b/note.txt", "pinned-ok");
    h.fs.writeFile("/other/note.txt", "other-dir");

    expect(h.getcwd().value).toBe("/");
    expect(h.chdir("/a/b")).toBe(0);
    expect(h.getcwd().value).toBe("/a/b");

    // Stat cache on cwdHandle sees /a/b/note.txt before rename and invalidates cleanly on chdir.
    const before = h.openAt(WASI_AT_FDCWD, "note.txt");
    expect(before.errno).toBe(0);
    expect(h.p1Call("fd_close")(before.fd)).toBe(0);

    // Rename /a/b -> /a/renamed while it is cwd: getcwd and AT_FDCWD open follow the inode.
    const from = h.fs.resolveAbsolute("/a/b", false);
    const to = h.fs.resolveAbsolute("/a/renamed", false);
    expect(h.fs.rename(from, to)).toBe(0);
    expect(h.getcwd().value).toBe("/a/renamed");

    const after = h.openAt(WASI_AT_FDCWD, "note.txt");
    expect(after.errno).toBe(0);
    const entry = h.host.wasi.descriptors.get(after.fd)!;
    expect(entry.resource.kind).toBe("file");
    const buf = new Uint8Array(16);
    const n = h.fs.read(entry.resource.kind === "file" ? entry.resource.handle : -1, [buf], 0);
    expect(decoder.decode(buf.subarray(0, n))).toBe("pinned-ok");
    expect(h.p1Call("fd_close")(after.fd)).toBe(0);

    // Open /other as directory fd and fchdir into it; relative lookup must not return stale /a/renamed cache.
    const otherDir = h.openAt(3, "other", O_DIRECTORY);
    expect(otherDir.errno).toBe(0);
    expect(h.fchdir(otherDir.fd)).toBe(0);
    expect(h.p1Call("fd_close")(otherDir.fd)).toBe(0);
    expect(h.getcwd().value).toBe("/other");

    const otherNote = h.openAt(WASI_AT_FDCWD, "note.txt");
    expect(otherNote.errno).toBe(0);
    const otherEntry = h.host.wasi.descriptors.get(otherNote.fd)!;
    const otherBuf = new Uint8Array(16);
    const otherN = h.fs.read(
      otherEntry.resource.kind === "file" ? otherEntry.resource.handle : -1,
      [otherBuf],
      0,
    );
    expect(decoder.decode(otherBuf.subarray(0, otherN))).toBe("other-dir");
    expect(h.p1Call("fd_close")(otherNote.fd)).toBe(0);
  });

  test("I9: getcwd reports ERANGE with exact byte length, ENOENT after unlinking cwd, and EFAULT/EINVAL on bad spans", () => {
    const h = createWasiCwdHarness();
    h.fs.mkdirp("/tmp/ephemeral");
    expect(h.chdir("/tmp/ephemeral")).toBe(0);

    // Capacity 0 probes exact length and returns ERANGE (68).
    const probe = h.getcwd(0);
    expect(probe.errno).toBe(68);
    expect(probe.used).toBe("/tmp/ephemeral".length);

    // Short buffer returns ERANGE without writing partial bytes.
    new Uint8Array(h.host.memory.buffer, BUF_PTR, 16).fill(0xaa);
    const shortRes = h.getcwd(4);
    expect(shortRes.errno).toBe(68);
    expect(shortRes.used).toBe("/tmp/ephemeral".length);
    expect(new Uint8Array(h.host.memory.buffer, BUF_PTR, 4)).toEqual(
      new Uint8Array([0xaa, 0xaa, 0xaa, 0xaa]),
    );

    // Overlapping buf and used pointers -> EINVAL (28); out-of-bounds -> EFAULT (21).
    expect(h.fsCall("getcwd")(OUT_PTR, 16, OUT_PTR)).toBe(28);
    expect(h.fsCall("getcwd")(h.host.memory.buffer.byteLength, 1, OUT_PTR)).toBe(21);

    // Removing the current directory makes getcwd return ENOENT (44).
    expect(h.fs.remove("/tmp/ephemeral")).toBe(true);
    expect(h.getcwd().errno).toBe(44);
  });

  test("I9: preopen attenuation is enforced on WASI_AT_FDCWD and fd_fdstat_get(AT_FDCWD)", () => {
    const h = createWasiCwdHarness({ rootRights: READONLY_DIR_RIGHTS });
    h.fs.writeFile("/work/read.txt", "ro");
    expect(h.chdir("/work")).toBe(0);

    // fd_fdstat_get(WASI_AT_FDCWD) reports FT_DIRECTORY (3) and the root preopen's attenuated rights.
    expect(h.p1Call("fd_fdstat_get")(WASI_AT_FDCWD, STAT_PTR)).toBe(0);
    expect(h.view().getUint8(STAT_PTR)).toBe(3);
    expect(h.view().getBigUint64(STAT_PTR + 8, true)).toBe(READONLY_DIR_RIGHTS);
    expect(h.view().getBigUint64(STAT_PTR + 16, true)).toBe(READONLY_DIR_RIGHTS);

    // Read-only relative open succeeds; O_CREAT is blocked with ENOTCAPABLE (76).
    const ro = h.openAt(WASI_AT_FDCWD, "read.txt", 0, RIGHT_FD_READ, 0n);
    expect(ro.errno).toBe(0);
    expect(h.p1Call("fd_close")(ro.fd)).toBe(0);

    const denied = h.openAt(WASI_AT_FDCWD, "created.txt", O_CREAT, RIGHT_PATH_CREATE_FILE, 0n);
    expect(denied.errno).toBe(76);
  });

  test("I9: without a '/' preopen, AT_FDCWD fails EBADF, chdir/fchdir fail ENOTCAPABLE, while getcwd and explicit preopens still work", () => {
    const h = createWasiCwdHarness({ preopens: { "/sub": "/sub" } });
    h.fs.writeFile("/sub/item.txt", "scoped");

    // Kernel getcwd still works without '/' preopen (e.g. stdout-only exec).
    expect(h.getcwd().errno).toBe(0);
    expect(h.getcwd().value).toBe("/");

    // chdir, fchdir, and AT_FDCWD operations require a '/' preopen.
    expect(h.chdir("/sub")).toBe(76);
    expect(h.fchdir(3)).toBe(76);
    expect(h.p1Call("fd_fdstat_get")(WASI_AT_FDCWD, STAT_PTR)).toBe(8);
    expect(h.openAt(WASI_AT_FDCWD, "item.txt").errno).toBe(8);

    // Stock Preview 1 explicit subpath preopen (fd 3 = /sub) remains completely functional.
    const opened = h.openAt(3, "item.txt");
    expect(opened.errno).toBe(0);
    expect(h.p1Call("fd_close")(opened.fd)).toBe(0);

    // fchdir validates fd before root authority check: bad fd -> EBADF (8), non-dir -> ENOTDIR (54).
    expect(h.fchdir(999)).toBe(8);
    const fileFd = h.openAt(3, "item.txt");
    expect(h.fchdir(fileFd.fd)).toBe(54);
    expect(h.p1Call("fd_close")(fileFd.fd)).toBe(0);
  });

  test("Phase 1 fork child chdir/fchdir/getcwd stay isolated from parent after forkExitChild", async () => {
    const { spawnHost, attachGuest } = await createKernelHarness();
    const parent = attachGuest(1, 200);
    await parent.mkdir("/parent-dir", 0o755);
    await parent.mkdir("/child-dir", 0o755);
    await parent.chdir("/parent-dir");

    const childKey = (await spawnHost.handle(
      { type: "forkEnterChild", parentLaneId: 1, childContext: 201, childTaskPid: 201 },
      9,
    )) as bigint;

    // Fork child inherits parent's cwd and can chdir/fchdir independently on the same lane.
    expect(decoder.decode(await parent.getcwd())).toBe("/parent-dir");
    const childDirFd = await parent.open("/child-dir", { access: "read", directory: true });
    await parent.fchdir(childDirFd);
    expect(decoder.decode(await parent.getcwd())).toBe("/child-dir");
    await parent.closeFd(childDirFd);

    await spawnHost.handle(
      { type: "forkExitChild", parentLaneId: 1, childContextKey: childKey, mode: "exit" },
      9,
    );

    // Parent resumes with its original cwd untouched.
    expect(decoder.decode(await parent.getcwd())).toBe("/parent-dir");
  });

  test("SpawnHost attachSpawnedLane applies requested cwd and resets '/' without clobbering staged chdir", async () => {
    const { spawnHost, processTable, attachGuest } = await createKernelHarness();
    const parent = attachGuest(1, 300);
    await parent.mkdir("/dir-a", 0o755);
    await parent.mkdir("/dir-b", 0o755);
    await parent.chdir("/dir-a");

    // 1. Adopted spawn with explicit cwd "/" resets inherited /dir-a back to "/".
    await spawnHost.handle({ type: "spawnFds", sourceContext: 300, childContext: 301, fds: [] }, 0);
    const sab301 = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab301), WORD_OWNER_EPOCH, 1);
    const ch301 = new MessageChannel();
    await spawnHost.handle(
      {
        id: 1,
        type: "attachSpawnedLane",
        laneId: 2,
        context: 301,
        sab: sab301,
        doorbellPort: ch301.port1,
        mode: "adopt",
        sourceContext: 300,
        parentCaller: { ...ROOT_CALLER, contextKey: 300 },
        cwd: "/",
      },
      0,
    );
    expect(decoder.decode(await processTable.getcwd(301))).toBe("/");
    ch301.port2.close();

    // 2. Create-mode spawn with cwd "/dir-b" sets kernel cwd to "/dir-b".
    const sab302 = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab302), WORD_OWNER_EPOCH, 1);
    const ch302 = new MessageChannel();
    await spawnHost.handle(
      {
        id: 2,
        type: "attachSpawnedLane",
        laneId: 3,
        context: 302,
        sab: sab302,
        doorbellPort: ch302.port1,
        mode: "create",
        sourceContext: 300,
        parentCaller: { ...ROOT_CALLER, contextKey: 300 },
        cwd: "/dir-b",
      },
      0,
    );
    expect(decoder.decode(await processTable.getcwd(302))).toBe("/dir-b");
    ch302.port2.close();

    // 3. Staged context with chdir action + attachSpawnedLane omitting cwd preserves staged cwd.
    await spawnHost.handle(
      {
        type: "stageContext",
        parentContext: 300,
        childContext: 303,
        sameTask: false,
        dropCloexec: true,
        actions: [{ kind: "chdir", path: "/dir-b" }],
        preopens: [],
      },
      0,
    );
    const sab303 = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab303), WORD_OWNER_EPOCH, 1);
    const ch303 = new MessageChannel();
    await spawnHost.handle(
      {
        id: 3,
        type: "attachSpawnedLane",
        laneId: 4,
        context: 303,
        sab: sab303,
        doorbellPort: ch303.port1,
        mode: "adopt",
        sourceContext: 300,
        parentCaller: { ...ROOT_CALLER, contextKey: 300 },
      },
      0,
    );
    expect(decoder.decode(await processTable.getcwd(303))).toBe("/dir-b");
    ch303.port2.close();
  });

  test("Wasi without installLibcProfile still keeps stock Preview 1 preopen semantics", () => {
    const fs = new TestVfs();
    cleanups.push(() => fs.close());
    fs.writeFile("/hello.txt", "plain");
    const wasi = new Wasi({
      args: ["plain"],
      env: {},
      fs,
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
    });
    cleanups.push(() => wasi.descriptors.dispose());
    expect(wasi.descriptors.rootPreopen()?.preopen).toBe("/");
    expect(wasi.descriptors.get(3)?.preopen).toBe("/");
  });

  test("R1-F1: createRuntime() exec forwards requested cwd to stageSuccessor", async () => {
    const KernelWorker = kernelWorkerClass();
    const guestWorkers: {
      request?: RuntimeWorkerRequest;
      onmessage: ((event: MessageEvent) => void) | null;
      emit(data: unknown): void;
    }[] = [];
    const restoreWorker = swapGlobalWorker(
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        private readonly closeListeners: ((event: { readonly isTrusted: boolean }) => void)[] = [];
        private readonly guest?: (typeof guestWorkers)[number];

        constructor(url: string | URL) {
          if (String(url).includes("filesystem")) {
            return new KernelWorker() as unknown as this;
          }
          const entry = {
            request: undefined as RuntimeWorkerRequest | undefined,
            onmessage: null as ((event: MessageEvent) => void) | null,
            emit: (data: unknown) => {
              this.onmessage?.({ data } as MessageEvent);
            },
          };
          this.guest = entry;
          guestWorkers.push(entry);
        }

        addEventListener(
          type: string,
          listener: (event: { readonly isTrusted: boolean }) => void,
        ): void {
          if (type === "close") this.closeListeners.push(listener);
        }
        removeEventListener(): void {}
        postMessage(message: RuntimeWorkerRequest): void {
          if (this.guest) this.guest.request = message;
        }
        terminate(): void {
          for (const listener of this.closeListeners.splice(0)) listener({ isTrusted: true });
        }
      } as unknown as typeof Worker,
    );
    cleanups.push(restoreWorker);

    const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: "https://example.test/filesystem.js",
        processOwner: inProcessOwner().source,
      },
    });
    cleanups.push(() => runtime.dispose());
    await runtime.filesystem.mkdirp("/old");
    await runtime.filesystem.mkdirp("/next");
    await runtime.filesystem.writeFile("/next/note.txt", "from-next");
    await runtime.filesystem.writeFile("/bin/source", "source", { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/next", "next", { mode: 0o755 });

    runtime.registerAdapter("capture", (context, service) =>
      service.launchWorker(context, {
        worker: "https://example.test/guest.js",
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      }),
    );
    runtime.registerProgram("/bin/source", {
      adapter: "capture",
      module: emptyModule,
      cooperative: true,
    });
    runtime.registerProgram("/bin/next", {
      adapter: "capture",
      module: emptyModule,
      cooperative: true,
    });

    const service = await runtime.processes();
    const transport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/old",
    });
    transport.data = { filesystem: runtime.filesystem.createIdentity() };
    await service.adoptRuntimeRoot(transport, { memory: [] });

    const rootDescriptors = new DescriptorTable();
    cleanups.push(() => rootDescriptors.dispose());
    const notices: WorkerProcessMessage[] = [];
    const unusedCodec = {
      export() {
        throw new Error("unused");
      },
      import() {
        throw new Error("unused");
      },
      discard() {},
    };
    const rootClient = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors: rootDescriptors,
      codec: unusedCodec,
      postMessage: (message) => notices.push(message),
      processOwner: service.processOwner(transport.pid),
    });

    const childPid = await publishHostSpawn(rootClient, transport.pid, {
      executable: "/bin/source",
      argv: ["/bin/source"],
      env: {},
      cwd: "/old",
      job: -1,
      fds: [],
    });
    for (const notice of notices.splice(0)) await service.runtimeMessage(notice, transport.pid);
    for (let i = 0; i < 100 && !guestWorkers[0]?.request; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const sourceWorker = guestWorkers[0]!;
    expect(sourceWorker.request?.runtimeProcess).toBeDefined();

    const childDescriptors = new DescriptorTable();
    cleanups.push(() => childDescriptors.dispose());
    const childNotices: WorkerProcessMessage[] = [];
    const childClient = new WorkerProcessClient({
      transport: sourceWorker.request!.runtimeProcess as WorkerProcessTransport,
      descriptors: childDescriptors,
      codec: unusedCodec,
      postMessage: (message) => childNotices.push(message),
      registerRevocation: () => () => {},
      prepareExec: () => ({ data: {} }),
    });

    const completion = childClient.exec(childPid, {
      executable: "/bin/next",
      argv: ["/bin/next"],
      env: {},
      cwd: "/next",
      fds: [],
    });
    for (const notice of childNotices.splice(0)) await service.runtimeMessage(notice, childPid);
    for (let i = 0; i < 100 && readExecCompletion(completion) === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(readExecCompletion(completion)?.result).toBe(0);
    sourceWorker.emit({ type: "replaced" });
    for (let i = 0; i < 100 && !guestWorkers[1]?.request; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const successorConn = guestWorkers[1]!.request!.filesystem as VfsConnection;
    expect(successorConn).toBeDefined();

    const guest = new VfsGuestClient({
      laneId: successorConn.laneId,
      sab: successorConn.sab,
      doorbellPort: successorConn.port,
      ownerEpoch: successorConn.ownerEpoch,
      caller: successorConn.caller,
    });
    cleanups.push(() => guest.close());
    expect(decoder.decode(await guest.getcwd())).toBe("/next");
    const fd = await guest.open("note.txt", { access: "read" });
    const buf = new Uint8Array(32);
    const n = await guest.read(fd, buf);
    expect(decoder.decode(buf.subarray(0, n))).toBe("from-next");
    await guest.closeFd(fd);
    guestWorkers[1]!.emit({ type: "exit", code: 0, signal: 0, sleep: "atomics" });
  });

  test("R1-F2: adoptRuntimeRoot initializes kernel cwd once and preserves later chdir across reconnect", async () => {
    const restoreWorker = swapGlobalWorker(kernelWorkerClass());
    cleanups.push(restoreWorker);
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: "https://example.test/filesystem.js",
        processOwner: inProcessOwner().source,
      },
    });
    cleanups.push(() => runtime.dispose());
    await runtime.filesystem.mkdirp("/work");
    await runtime.filesystem.mkdirp("/after");
    await runtime.filesystem.writeFile("/work/seen.txt", "in-work");

    const service = await runtime.processes();
    // Invalid cwd rejects cleanly without registering the root.
    const missingTransport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/missing-root-cwd",
    });
    missingTransport.data = { filesystem: runtime.filesystem.createIdentity() };
    await expect(service.adoptRuntimeRoot(missingTransport, { memory: [] })).rejects.toThrow();

    const rootIdentity = runtime.filesystem.createIdentity();
    const transport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/work",
    });
    transport.data = { filesystem: rootIdentity };
    await service.adoptRuntimeRoot(transport, { memory: [] });

    const conn1 = runtime.filesystem.connect(rootIdentity);
    const guest1 = new VfsGuestClient({
      laneId: conn1.laneId,
      sab: conn1.sab,
      doorbellPort: conn1.port,
      ownerEpoch: conn1.ownerEpoch,
      caller: conn1.caller,
    });
    cleanups.push(() => guest1.close());
    expect(decoder.decode(await guest1.getcwd())).toBe("/work");
    const fd = await guest1.open("seen.txt", { access: "read" });
    const seenBuf = new Uint8Array(16);
    const seenLen = await guest1.read(fd, seenBuf);
    expect(decoder.decode(seenBuf.subarray(0, seenLen))).toBe("in-work");
    await guest1.closeFd(fd);

    // Chdir in guest, then re-attach lane: kernel cwd must stay "/after", never reset to "/work".
    await guest1.chdir("/after");
    expect(decoder.decode(await guest1.getcwd())).toBe("/after");
    guest1.close();

    const conn2 = runtime.filesystem.connect(rootIdentity);
    const guest2 = new VfsGuestClient({
      laneId: conn2.laneId,
      sab: conn2.sab,
      doorbellPort: conn2.port,
      ownerEpoch: conn2.ownerEpoch,
      caller: conn2.caller,
    });
    cleanups.push(() => guest2.close());
    expect(decoder.decode(await guest2.getcwd())).toBe("/after");
  });

  test("R2-F1: failed adoptRuntimeRoot rolls back kernel cwd so retry with '/' starts at '/' and existing processes stay intact", async () => {
    const KernelWorker = kernelWorkerClass();
    const kernels: InstanceType<typeof KernelWorker>[] = [];
    const restoreWorker = swapGlobalWorker(
      class extends KernelWorker {
        constructor() {
          super();
          kernels.push(this);
        }
      } as unknown as typeof Worker,
    );
    cleanups.push(restoreWorker);
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: "https://example.test/filesystem.js",
        processOwner: inProcessOwner().source,
      },
    });
    cleanups.push(() => runtime.dispose());
    await runtime.filesystem.mkdirp("/work");
    await runtime.filesystem.mkdirp("/before");
    const service = await runtime.processes();
    const processTable = Reflect.get(kernels[0]!.kernel, "processTable") as KernelProcessTable;

    // 1. Early failure (throwing `memory` getter): kernel never retains a process record,
    //    and retrying with the same filesystem identity and cwd "/" starts at "/".
    const id1 = runtime.filesystem.createIdentity();
    const badMemTransport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/work",
    });
    badMemTransport.data = { filesystem: id1 };
    await expect(
      service.adoptRuntimeRoot(badMemTransport, {
        get memory(): never {
          throw new Error("memory getter failed");
        },
      }),
    ).rejects.toThrow("memory getter failed");
    expect(processTable.getProcess(id1.contextKey)).toBeUndefined();

    const retry1 = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/",
    });
    retry1.data = { filesystem: id1 };
    await service.adoptRuntimeRoot(retry1, { memory: [] });
    const conn1 = runtime.filesystem.connect(id1);
    const guest1 = new VfsGuestClient({
      laneId: conn1.laneId,
      sab: conn1.sab,
      doorbellPort: conn1.port,
      ownerEpoch: conn1.ownerEpoch,
      caller: conn1.caller,
    });
    cleanups.push(() => guest1.close());
    expect(decoder.decode(await guest1.getcwd())).toBe("/");

    // 2. Late failure after initProcessCwd (throwing `stop` getter in reserveRoot):
    //    rollback exits the newly-created kernel process so retry with "/" starts at "/".
    const id2 = runtime.filesystem.createIdentity();
    const badStopTransport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/work",
    });
    badStopTransport.data = { filesystem: id2 };
    await expect(
      service.adoptRuntimeRoot(badStopTransport, {
        memory: [],
        get stop(): never {
          throw new Error("stop getter failed");
        },
      }),
    ).rejects.toThrow("stop getter failed");
    expect(processTable.getProcess(id2.contextKey)).toBeUndefined();

    const retry2 = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/",
    });
    retry2.data = { filesystem: id2 };
    await service.adoptRuntimeRoot(retry2, { memory: [] });
    const conn2 = runtime.filesystem.connect(id2);
    const guest2 = new VfsGuestClient({
      laneId: conn2.laneId,
      sab: conn2.sab,
      doorbellPort: conn2.port,
      ownerEpoch: conn2.ownerEpoch,
      caller: conn2.caller,
    });
    cleanups.push(() => guest2.close());
    expect(decoder.decode(await guest2.getcwd())).toBe("/");

    // 3. Pre-existing connected process: late failure restores its previous cwd without killing it.
    const id3 = runtime.filesystem.createIdentity();
    const conn3 = runtime.filesystem.connect(id3);
    const guest3 = new VfsGuestClient({
      laneId: conn3.laneId,
      sab: conn3.sab,
      doorbellPort: conn3.port,
      ownerEpoch: conn3.ownerEpoch,
      caller: conn3.caller,
    });
    cleanups.push(() => guest3.close());
    await guest3.chdir("/before");
    expect(decoder.decode(await guest3.getcwd())).toBe("/before");

    const existingFailTransport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/work",
    });
    existingFailTransport.data = { filesystem: id3 };
    await expect(
      service.adoptRuntimeRoot(existingFailTransport, {
        memory: [],
        get stop(): never {
          throw new Error("late failure on existing process");
        },
      }),
    ).rejects.toThrow("late failure on existing process");
    expect(processTable.getProcess(id3.contextKey)).toBeDefined();
    expect(decoder.decode(await guest3.getcwd())).toBe("/before");

    // 4. Pre-existing process whose cwd is unlinked: late failure restores the unlinked inode ref
    //    (so getcwd still fails ENOENT rather than silently pointing at "/work").
    await runtime.filesystem.remove("/before");
    await expect(guest3.getcwd()).rejects.toThrow();

    const unlinkedFailTransport = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/work",
    });
    unlinkedFailTransport.data = { filesystem: id3 };
    await expect(
      service.adoptRuntimeRoot(unlinkedFailTransport, {
        memory: [],
        get stop(): never {
          throw new Error("late failure on unlinked cwd");
        },
      }),
    ).rejects.toThrow("late failure on unlinked cwd");
    expect(processTable.getProcess(id3.contextKey)).toBeDefined();
    await expect(guest3.getcwd()).rejects.toThrow();
  });

  test("AT_FDCWD chmod and setTimes accept '.', './', 'sub/.', and '/' (tar -p cwd restore)", async () => {
    const { engine, attachGuest } = await createKernelHarness();
    const client = attachGuest(1, 610);
    await client.mkdir("/tar-out", 0o755);
    await client.mkdir("/tar-out/sub", 0o755);
    await client.chdir("/tar-out");

    await client.setTimes("./", 111_000n, 222_000n);
    const dotSlashStat = await engine.statPath(encoder.encode("/tar-out"));
    expect(dotSlashStat.atimeNs).toBe(111_000n);
    expect(dotSlashStat.mtimeNs).toBe(222_000n);

    await client.chmod("./", 0o750);
    expect((await engine.statPath(encoder.encode("/tar-out"))).mode & 0o777).toBe(0o750);

    await client.setTimes("sub/.", 333_000n, 444_000n);
    await client.chmod("sub/.", 0o700);
    const subStat = await engine.statPath(encoder.encode("/tar-out/sub"));
    expect(subStat.atimeNs).toBe(333_000n);
    expect(subStat.mtimeNs).toBe(444_000n);
    expect(subStat.mode & 0o777).toBe(0o700);

    await client.setTimes("/", 555_000n, 666_000n);
    const rootStat = await engine.statPath(encoder.encode("/"));
    expect(rootStat.atimeNs).toBe(555_000n);
    expect(rootStat.mtimeNs).toBe(666_000n);
  });

  test("R4-F1: cwd rollback uses atomic swap generation so same-dir and interleaved concurrent chdir survive", async () => {
    const { engine, spawnHost, attachGuest } = await createKernelHarness();
    const client = attachGuest(1, 620);
    await client.mkdir("/before", 0o755);
    await client.mkdir("/work", 0o755);
    await client.mkdir("/other", 0o755);
    await client.chdir("/before");

    // 1. Same-directory chdir("/work") after initProcessCwd("/work"): rollback must keep "/work".
    const txSameDir = (await spawnHost.handle(
      {
        id: 10,
        type: "initProcessCwd",
        context: 620,
        cwd: "/work",
        caller: { ...ROOT_CALLER, contextKey: 620 },
      },
      0,
    )) as number;
    await client.chdir("/work");
    await spawnHost.handle({ id: 11, type: "rollbackProcessCwd", txId: txSameDir }, 0);
    expect(decoder.decode(await client.getcwd())).toBe("/work");

    // 2. Concurrent chdir("/other") while initProcessCwd("/work") is resolving:
    //    swapCwd atomically captures "/other" as the displaced ref, so rollback restores "/other"
    //    rather than stale "/before".
    await client.chdir("/before");
    const origRetain = engine.retainDirectory.bind(engine);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let paused = false;
    engine.retainDirectory = async (path, caller, cwd) => {
      if (!paused && decoder.decode(path) === "/work") {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      return origRetain(path, caller, cwd);
    };
    let txInterleaved: number;
    try {
      const pendingInit = spawnHost.handle(
        {
          id: 12,
          type: "initProcessCwd",
          context: 620,
          cwd: "/work",
          caller: { ...ROOT_CALLER, contextKey: 620 },
        },
        0,
      ) as Promise<number>;
      await entered.promise;
      await client.chdir("/other");
      resume.resolve();
      txInterleaved = await pendingInit;
    } finally {
      engine.retainDirectory = origRetain;
    }
    expect(decoder.decode(await client.getcwd())).toBe("/work");
    await spawnHost.handle({ id: 13, type: "rollbackProcessCwd", txId: txInterleaved }, 0);
    expect(decoder.decode(await client.getcwd())).toBe("/other");
  });

  test("R5: stale cwd rollback ignores replacement process after PID reuse and string chdir('/') enforces search permission", async () => {
    const { processTable, spawnHost, attachGuest } = await createKernelHarness();
    const setup = attachGuest(1, 1);
    await setup.mkdir("/before", 0o755);
    await setup.mkdir("/other", 0o755);
    const caller = { ...ROOT_CALLER, contextKey: 630 };

    // 1a. Stale rollback (created=true) after PID exit + replacement process with same PID and cwdGeneration=1.
    const staleCreatedTx = (await spawnHost.handle(
      { id: 20, type: "initProcessCwd", context: 630, cwd: "/", caller },
      0,
    )) as number;
    await processTable.exitProcess(630);
    const replacement1 = processTable.createProcess({ context: 630, caller });
    await processTable.chdir(630, "/other");
    expect(replacement1.cwdGeneration).toBe(1);
    await spawnHost.handle({ id: 21, type: "rollbackProcessCwd", txId: staleCreatedTx }, 0);
    expect(processTable.getProcess(630)?.contextKey).toBe(replacement1.contextKey);
    expect(decoder.decode(await processTable.getcwd(630))).toBe("/other");

    // 1b. Stale rollback (created=false) after PID exit + replacement process with same PID and matching cwdGeneration.
    const staleExistingTx = (await spawnHost.handle(
      { id: 22, type: "initProcessCwd", context: 630, cwd: "/before", caller },
      0,
    )) as number;
    expect(replacement1.cwdGeneration).toBe(2);
    await processTable.exitProcess(630);
    const replacement2 = processTable.createProcess({ context: 630, caller });
    await processTable.chdir(630, "/before");
    await processTable.chdir(630, "/other");
    expect(replacement2.cwdGeneration).toBe(2);
    await spawnHost.handle({ id: 23, type: "rollbackProcessCwd", txId: staleExistingTx }, 0);
    expect(processTable.getProcess(630)?.contextKey).toBe(replacement2.contextKey);
    expect(decoder.decode(await processTable.getcwd(630))).toBe("/other");

    // 2. String chdir("/") enforces execute permission on root directory (same as byte path).
    const budget = new TmpfsBudget(4 * 1024 * 1024);
    const strictEngine = new VfsEngine({ tmpfsBudget: budget });
    await strictEngine.mount({
      at: "/",
      driver: new TmpfsDriver({
        volumeId: "strict-root",
        budget,
        rootMode: 0o700,
        uid: 0,
        gid: 0,
      }),
      type: "tmpfs",
    });
    const strictTable = new KernelProcessTable(strictEngine);
    strictTable.createProcess({
      context: 631,
      caller: { uid: 1000, gid: 1000, groups: [], contextKey: 631, umask: 0o022 },
    });
    await expect(strictTable.chdir(631, "/")).rejects.toMatchObject({ errno: Errno.EACCES });
    await expect(strictTable.chdir(631, encoder.encode("/"))).rejects.toMatchObject({
      errno: Errno.EACCES,
    });
    await strictTable.exitAll();
  });

  test("R1-F3: SpawnHost.attach rejects invalid explicit cwd and rolls back the lane", async () => {
    const { spawnHost, supervisor, attachGuest } = await createKernelHarness();
    const parent = attachGuest(1, 400);
    await parent.mkdir("/parent-dir", 0o755);
    await parent.chdir("/parent-dir");

    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1);
    const ch = new MessageChannel();
    await expect(
      spawnHost.handle(
        {
          id: 99,
          type: "attachSpawnedLane",
          laneId: 9,
          context: 401,
          sab,
          doorbellPort: ch.port1,
          mode: "create",
          sourceContext: 400,
          parentCaller: { ...ROOT_CALLER, contextKey: 400 },
          cwd: "/does-not-exist",
        },
        0,
      ),
    ).rejects.toThrow();
    ch.port2.close();
    expect(supervisor.hasLane(9)).toBe(false);
  });

  test("R1-F4: fork-child chdir + rename + replacement preserves staged inode-pinned cwd", async () => {
    const f = await ownerVfsFixture();
    cleanups.push(() => f.dispose());

    const parent = await f.source();
    await parent.lane.mkdir("/orig", 0o755);
    const noteFd = await parent.lane.open("/orig/leaf.txt", {
      access: "write",
      create: true,
      mode: 0o644,
    });
    await parent.lane.write(noteFd, encoder.encode("fork-leaf"));
    await parent.lane.closeFd(noteFd);

    // Enter fork child via FORK_RESERVE, chdir into /orig, then rename /orig -> /moved.
    const processOwner = parent.worker.request.processOwner!;
    const parentOwnerLane = new OwnerRequestLane(
      { lane: processOwner.lane, body: processOwner.body },
      processOwner.doorbell,
    );
    const awaitOwnerLane = async (id: number) => {
      const deadline = performance.now() + 5_000;
      let reply: number | undefined;
      while ((reply = parentOwnerLane.result(id)) === undefined) {
        if (performance.now() > deadline) throw new Error("owner lane reply timed out");
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      return reply;
    };
    const reserveId = parentOwnerLane.publishFixed(
      writeOwnerForkReserveFixed(parentOwnerLane.scratch),
      false,
    );
    const reservedPid = await awaitOwnerLane(reserveId);
    expect(reservedPid).toBeGreaterThan(0);

    await parent.lane.chdir("/orig");
    await parent.lane.rename("/orig", "/moved");
    expect(decoder.decode(await parent.lane.getcwd())).toBe("/moved");

    // Register a valid fork-exec Wasm target reusing the fixture launcher, precommit-resolve it,
    // then commit FORK_EXEC sending transport cwd "/" with no stageActions chdir: fork child's
    // staged inode-pinned cwdRef must survive SpawnReceipts -> SpawnHost.attach.
    const brokerOptions = Reflect.get(f.broker, "options") as { registry: ExecutableRegistry };
    const baseEntry = await brokerOptions.registry.resolve("guest", "/");
    baseEntry.lease?.release();
    expect(baseEntry.kind).toBe("module");
    if (baseEntry.kind === "module") {
      brokerOptions.registry.register("fork-guest", {
        adapter: baseEntry.adapter,
        module: buildWasmFixture("valid"),
        interruptible: true,
        execution: baseEntry.execution,
      });
    }
    const execRequestId = parentOwnerLane.nextId;
    const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES);
    await f.broker.runtimeMessage(
      {
        type: "runtime-proc",
        operation: "fork-exec-resolve",
        transport: parent.transport,
        requestId: execRequestId,
        reservationPid: reservedPid,
        executable: "fork-guest",
        cwd: "/",
        argv: ["fork-guest"],
        completion,
      },
      parent.pid,
    );
    expect(readExecCompletion(completion)?.result).toBe(0);

    const execId = parentOwnerLane.publish(
      encodeOwnerForkExec(
        reservedPid,
        { signalMask: 0n, signalIgnore: 0n, signalPending: 0n },
        {
          executable: "fork-guest",
          argv: ["fork-guest"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [],
          bindings: [],
          resources: [],
          launchData: false,
        },
      ),
    );
    const childPid = await awaitOwnerLane(execId);
    expect(childPid).toBe(reservedPid);
    await f.flush();
    const child = await f.image(childPid);

    expect(decoder.decode(await child.lane.getcwd())).toBe("/moved");
    const leafFd = await child.lane.open("leaf.txt", { access: "read" });
    const leafBuf = new Uint8Array(32);
    const leafLen = await child.lane.read(leafFd, leafBuf);
    expect(decoder.decode(leafBuf.subarray(0, leafLen))).toBe("fork-leaf");
    await child.lane.closeFd(leafFd);
  });

  test("R1-F7: RENAME_AT with two AT_FDCWD operands takes one cwd snapshot across concurrent sibling chdir", async () => {
    const { engine, attachGuest } = await createKernelHarness();
    const lane1 = attachGuest(1, 500);
    const lane2 = attachGuest(2, 500);
    await lane1.mkdir("/before", 0o755);
    await lane1.mkdir("/after", 0o755);
    const fd = await lane1.open("/before/note.txt", {
      access: "write",
      create: true,
      mode: 0o644,
    });
    await lane1.write(fd, encoder.encode("one-snapshot"));
    await lane1.closeFd(fd);
    await lane1.chdir("/before");

    // Pause after the first openParentRoot call while lane2 changes the process's cwd to /after.
    const origWasiOpsHost = engine.wasiOpsHost.bind(engine);
    const firstLookupDone = Promise.withResolvers<void>();
    const releaseSecondLookup = Promise.withResolvers<void>();
    let openCalls = 0;
    let intercepted = true;
    engine.wasiOpsHost = () => {
      const host = origWasiOpsHost();
      const origOpenParentRoot = host.openParentRoot.bind(host);
      return {
        ...host,
        openParentRoot: async (...args) => {
          const result = await origOpenParentRoot(...args);
          if (intercepted && ++openCalls === 1) {
            firstLookupDone.resolve();
            await releaseSecondLookup.promise;
          }
          return result;
        },
      };
    };

    try {
      const renamePending = lane1.rename("note.txt", "renamed.txt");
      await firstLookupDone.promise;
      await lane2.chdir("/after");
      releaseSecondLookup.resolve();
      await renamePending;
    } finally {
      intercepted = false;
      engine.wasiOpsHost = origWasiOpsHost;
    }

    // Both source and destination resolved under /before, not split across /before and /after.
    const moved = await engine.statPath(encoder.encode("/before/renamed.txt"));
    expect(moved.size).toBe(12n);
    await expect(engine.statPath(encoder.encode("/after/renamed.txt"))).rejects.toThrow();
  });

  test("R1-F8: setTimes preserves signed pre-epoch i64 timestamps and WASI unsigned u64 timestamps", async () => {
    const { engine, attachGuest } = await createKernelHarness();
    const client = attachGuest(1, 600);
    const fd = await client.open("/ts.txt", { access: "write", create: true, mode: 0o644 });
    await client.closeFd(fd);

    await client.setTimes("/ts.txt", -2n, -1n);
    const negStat = await engine.statPath(encoder.encode("/ts.txt"));
    expect(negStat.atimeNs).toBe(-2n);
    expect(negStat.mtimeNs).toBe(-1n);

    // High unsigned WASI u64 timestamps (>= 2^63) also round-trip intact via WASI adapter.
    const fs = new TestVfs();
    cleanups.push(() => fs.close());
    fs.writeFile("/wasi-ts.txt", "ok");
    const highAtime = 0x8000_0000_0000_0001n;
    const highMtime = 0xffff_ffff_ffff_fffen;
    const resolved = fs.resolve(fs.preopen("/"), "wasi-ts.txt");
    if (typeof resolved === "number" || resolved.node === undefined) {
      throw new Error("expected resolved file handle");
    }
    expect(fs.setTimes(resolved.node, highAtime, highMtime)).toBe(0);
    const wasiStat = fs.stat(resolved.node);
    expect(wasiStat.atime).toBe(highAtime);
    expect(wasiStat.mtime).toBe(highMtime);
  });
});

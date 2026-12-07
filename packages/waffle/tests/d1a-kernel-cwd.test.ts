import { afterEach, describe, expect, test } from "bun:test";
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
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { TestVfs } from "./vfs-test-fs.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ROOT_CALLER = { uid: 1000, gid: 1000, groups: [], pid: 1, umask: 0o022 };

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

  function attachGuest(laneId: number, pid: number): VfsGuestClient {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1);
    const ch = new MessageChannel();
    const admitted = supervisor.registerExternalLane(laneId, sab);
    dispatcher.attachLane(admitted.view, ch.port1, { caller: { ...ROOT_CALLER, pid } });
    const client = new VfsGuestClient({
      laneId,
      sab,
      doorbellPort: ch.port2,
      ownerEpoch: 1,
      caller: { ...ROOT_CALLER, pid },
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
      { type: "forkEnterChild", parentLaneId: 1, childPid: 201, childTaskPid: 201 },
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
    await spawnHost.handle({ type: "spawnFds", parentPid: 300, childPid: 301, fds: [] }, 0);
    const sab301 = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    Atomics.store(new Int32Array(sab301), WORD_OWNER_EPOCH, 1);
    const ch301 = new MessageChannel();
    await spawnHost.handle(
      {
        id: 1,
        type: "attachSpawnedLane",
        laneId: 2,
        pid: 301,
        sab: sab301,
        doorbellPort: ch301.port1,
        mode: "adopt",
        parentPid: 300,
        parentCaller: { ...ROOT_CALLER, pid: 300 },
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
        pid: 302,
        sab: sab302,
        doorbellPort: ch302.port1,
        mode: "create",
        parentPid: 300,
        parentCaller: { ...ROOT_CALLER, pid: 300 },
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
        parentPid: 300,
        childPid: 303,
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
        pid: 303,
        sab: sab303,
        doorbellPort: ch303.port1,
        mode: "adopt",
        parentPid: 300,
        parentCaller: { ...ROOT_CALLER, pid: 300 },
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
});

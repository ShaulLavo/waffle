import { afterEach, describe, expect, test } from "bun:test";
import { processBindingOptions } from "../browser/worker/process-bindings.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import { ProcessError, ProcessErrno } from "../core/control/errors.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { sameInode } from "../core/fd-reopen.js";
import type { FileHandle, FileStat, FileSystem } from "../core/filesystem.js";
import { encodePathBytes } from "../core/path-bytes.js";
import { RIGHT_FD_WRITE } from "../core/rights.js";
import { O_CREAT } from "../core/wasi/constants.js";
import {
  CONTROL_GRANT_BYTES,
  consumedControlBytes,
  createSharedControlAllocator,
} from "../memory/control.js";
import { SharedMemoryLedger, bytes, declareSharedMemoryPlatform } from "../memory/reservations.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import {
  createWorkerProcessTransport,
  workerProcessPipeRegistry,
  type WorkerSpawnTransfer,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno } from "../vfs/errno.js";
import {
  VFS_LANE_BYTES,
  VfsRuntimeClient,
  createProcessVfsIdentity,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { dispatchWasiOp } from "../vfs/transport/kernel-ops-wasi.js";
import type { Phase2DispatchHost } from "../vfs/transport/kernel-ops-p2.js";
import { FcntlFdCmd, OpenFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js";
import { ROOT_CALLER } from "../vfs/types.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { link } from "./fixtures/runtime-fs-guest.js";
import { connectTestVfsIdentity, createTestVfsIdentity, TestVfs } from "./vfs-test-fs.js";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

function testVfs(): TestVfs {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  return fs;
}

/** The kernel FD behind an open adapter handle (white-box: proves the number was reused). */
function kernelFd(fs: TestVfs, handle: FileHandle): number {
  const handles = (fs as unknown as { handles: Map<FileHandle, { kind: string; fd?: number }> })
    .handles;
  const rec = handles.get(handle);
  if (rec?.kind !== "open" || rec.fd === undefined) throw new Error("handle is not open");
  return rec.fd;
}

function openDirectory(fs: TestVfs, root: FileHandle, path: string): FileHandle {
  const resolved = fs.resolve(root, path);
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error(path);
  fs.retain(resolved.node);
  return resolved.node;
}

function exists(fs: TestVfs, dir: FileHandle, name: string): boolean {
  const resolved = fs.resolve(dir, name, false);
  if (typeof resolved === "number") throw new Error(`resolve ${name}: ${resolved}`);
  return resolved.node !== undefined;
}

function linkTarget(fs: TestVfs, dir: FileHandle, name: string): string {
  const resolved = fs.resolve(dir, name, false);
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error(name);
  return fs.readlink(resolved.node);
}

describe("descriptor-scoped caches", () => {
  test("a reused directory FD never answers from the closed directory's lookups", () => {
    const fs = testVfs();
    fs.mkdirp("/a");
    fs.mkdirp("/b");
    fs.writeFile("/a/only-a", "A");
    fs.writeFile("/b/only-b", "B");
    link(fs, "/a/link", "only-a");
    link(fs, "/b/link", "only-b");
    const root = fs.preopen("/");

    const a = openDirectory(fs, root, "a");
    const fd = kernelFd(fs, a);
    expect(exists(fs, a, "only-a")).toBe(true);
    expect(exists(fs, a, "only-b")).toBe(false);
    expect(fs.probe(a, ["only-a"], "file")).toBe(0);
    expect(fs.probe(a, ["only-b"], "file")).toBe(-1);
    expect(fs.realpath(a, "link", true)).toBe("/a/only-a");
    expect(linkTarget(fs, a, "link")).toBe("only-a");
    fs.release(a);

    const b = openDirectory(fs, root, "b");
    expect(kernelFd(fs, b)).toBe(fd);
    expect(exists(fs, b, "only-a")).toBe(false);
    expect(exists(fs, b, "only-b")).toBe(true);
    expect(fs.probe(b, ["only-a"], "file")).toBe(-1);
    expect(fs.probe(b, ["only-b"], "file")).toBe(0);
    expect(fs.realpath(b, "link", true)).toBe("/b/only-b");
    expect(linkTarget(fs, b, "link")).toBe("only-b");
    fs.release(b);
  });

  test("closing a directory drops the cache entries it scoped", () => {
    const fs = testVfs();
    fs.mkdirp("/c");
    fs.writeFile("/c/f", "x");
    const root = fs.preopen("/");
    const statCache = (fs as unknown as { statCache: { size: number } }).statCache;
    const before = statCache.size;
    const c = openDirectory(fs, root, "c");
    exists(fs, c, "f");
    exists(fs, c, "missing");
    expect(statCache.size).toBeGreaterThan(before);
    fs.release(c);
    expect(statCache.size).toBe(before);
  });
});

describe("open access", () => {
  test("a write-only file opens for writing through path_open", () => {
    const fs = testVfs();
    fs.mkdirp("/w");
    fs.writeFile("/w/secret", "old", 0o600);
    const node = fs.lookup("/w/secret");
    if (!node) throw new Error("missing /w/secret");
    node.mode = 0o200;

    const host = createPathOpenHost(fs);
    cleanup.push(() => host.wasi.descriptors.dispose());
    const opened = host.openRaw(3, "w/secret", { base: RIGHT_FD_WRITE, inheriting: 0n });
    expect(opened.errno).toBe(0);
    const resource = host.wasi.descriptors.get(opened.fd)?.resource;
    if (resource?.kind !== "file") throw new Error("expected a file descriptor");
    expect(fs.write(resource.handle, [encoder.encode("new")], 0)).toBe(3);
    expect(host.close(opened.fd)).toBe(0);

    node.mode = 0o600;
    expect(decoder.decode(fs.readFile("/w/secret"))).toBe("new");
  });
});

interface Dirent {
  readonly cookie: bigint;
  readonly ino: bigint;
  readonly name: string;
}

/** Complete records in one `fd_readdir` buffer; a cut-off last record is left for the next call. */
function parseDirents(bytes: Uint8Array): Dirent[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Dirent[] = [];
  let off = 0;
  while (off + 24 <= bytes.byteLength) {
    const nameLen = view.getUint32(off + 16, true);
    if (off + 24 + nameLen > bytes.byteLength) break;
    out.push({
      cookie: view.getBigUint64(off, true),
      ino: view.getBigUint64(off + 8, true),
      name: decoder.decode(bytes.subarray(off + 24, off + 24 + nameLen)),
    });
    off += 24 + nameLen;
  }
  return out;
}

/** Read from `cookie` to the end with `bufLen`-byte buffers, as wasi-libc's readdir does. */
function readAllDirents(fs: TestVfs, dir: FileHandle, bufLen: number, cookie = 0n): Dirent[] {
  let out: Dirent[] = [];
  for (let calls = 0; calls < 1000; calls++) {
    const bytes = fs.readdirPage(dir, cookie, bufLen);
    const page = parseDirents(bytes);
    out = out.concat(page);
    if (bytes.byteLength < bufLen) return out;
    if (page.length === 0) throw new Error("buffer too small for one record");
    cookie = page[page.length - 1]!.cookie;
  }
  throw new Error("readdir never finished");
}

describe("fd_readdir", () => {
  test("`..` carries the parent's inode, and the root is its own parent", () => {
    const fs = testVfs();
    fs.mkdirp("/p/child");
    const root = fs.preopen("/");
    const child = openDirectory(fs, root, "p/child");
    const parentIno = BigInt(fs.lookup("/p")!.ino);
    const childEntries = parseDirents(fs.readdirPage(child, 0n, 4096));
    expect(childEntries[0]).toMatchObject({ name: ".", ino: BigInt(fs.lookup("/p/child")!.ino) });
    expect(childEntries[1]).toMatchObject({ name: "..", ino: parentIno });
    const rootIno = BigInt(fs.stat(root).ino);
    const rootEntries = parseDirents(fs.readdirPage(root, 0n, 4096));
    expect(rootEntries[1]).toMatchObject({ name: "..", ino: rootIno });
    fs.release(child);
  });

  test("tiny buffers page through every entry once, fetching only what fits", () => {
    const fs = testVfs();
    const names = Array.from({ length: 40 }, (_, i) => `entry-${String(i).padStart(2, "0")}`);
    fs.mkdirp("/many");
    for (const name of names) fs.writeFile(`/many/${name}`, "");
    const root = fs.preopen("/");
    const dir = openDirectory(fs, root, "many");

    const limits: number[] = [];
    const client = fs.client as unknown as { invokeSync: (...args: unknown[]) => unknown };
    const invoke = client.invokeSync.bind(client);
    client.invokeSync = (...args: unknown[]) => {
      if (args[0] === VfsOpcode.READDIR_FD) limits.push(Number(args[3]));
      return invoke(...args);
    };
    const all = readAllDirents(fs, dir, 40);
    client.invokeSync = invoke;

    expect(all.map((e) => e.name)).toEqual([".", ".."].concat(names));
    expect(new Set(all.map((e) => e.cookie)).size).toBe(all.length);
    expect(limits.length).toBeGreaterThan(1);
    for (const limit of limits) expect(limit).toBeLessThanOrEqual(3);
    fs.release(dir);
  });

  test.each([
    ["deleting", (fs: TestVfs) => fs.remove("/scan/b")],
    ["adding", (fs: TestVfs) => fs.writeFile("/scan/a", "")],
  ])("cookies stay on their entry when %s an earlier entry mid-scan", (_label, mutate) => {
    const fs = testVfs();
    fs.mkdirp("/scan");
    for (const name of ["b", "c", "d", "e", "f"]) fs.writeFile(`/scan/${name}`, "");
    const root = fs.preopen("/");
    const dir = openDirectory(fs, root, "scan");

    const first = parseDirents(fs.readdirPage(dir, 0n, 25 + 26 + 25 + 25));
    expect(first.map((e) => e.name)).toEqual([".", "..", "b", "c"]);
    mutate(fs);
    const rest = readAllDirents(fs, dir, 4096, first[first.length - 1]!.cookie);
    expect(rest.map((e) => e.name)).toEqual(["d", "e", "f"]);
    fs.release(dir);
  });
});

describe("inode identity and trailing slashes", () => {
  function fakeFs(stats: Record<number, FileStat & { readonly dev?: number }>): FileSystem {
    return { stat: (handle: number) => stats[handle]! } as unknown as FileSystem;
  }

  test("sameInode compares the device as well as the mount-local inode number", () => {
    const base = { kind: "directory", nlink: 1, size: 0, atime: 0n, mtime: 0n, ctime: 0n } as const;
    const fs = fakeFs({
      1: { ...base, ino: 5, dev: 1 },
      2: { ...base, ino: 5, dev: 2 },
      3: { ...base, ino: 5, dev: 1 },
    });
    expect(sameInode(fs, 1, 2)).toBe(false);
    expect(sameInode(fs, 1, 3)).toBe(true);
  });

  test("adapter stats carry the device", () => {
    const fs = testVfs();
    fs.mkdirp("/d");
    const root = fs.preopen("/");
    const d = openDirectory(fs, root, "d");
    expect(sameInode(fs, root, d)).toBe(false);
    expect((fs.stat(d) as FileStat & { dev?: number }).dev).toBeNumber();
    fs.release(d);
  });

  test("chmod and setTimes reject `file/` with ENOTDIR and accept `dir/`", () => {
    const fs = testVfs();
    fs.writeFile("/regular", "x", 0o600);
    fs.mkdirp("/folder");
    link(fs, "/folder-link", "folder");
    const root = fs.preopen("/");
    const rootFd = BigInt(kernelFd(fs, root));
    const chmod = (path: string) =>
      fs.client.invokeSync(VfsOpcode.CHMOD_AT, 0, rootFd, 0o644n, 0n, encodePathBytes(path)).errno;
    const touch = (path: string) =>
      fs.client.invokeSync(VfsOpcode.SET_TIMES_AT, 1 << 3, rootFd, 0n, 5n, encodePathBytes(path))
        .errno;

    expect(chmod("regular/")).toBe(Errno.ENOTDIR);
    expect(touch("regular/")).toBe(Errno.ENOTDIR);
    expect(fs.lookup("/regular")!.mode).toBe(0o600);
    expect(chmod("folder/")).toBe(0);
    expect(touch("folder/")).toBe(0);
    expect(chmod("folder-link/")).toBe(0);
    expect(touch("folder-link/")).toBe(0);
    expect(fs.lookup("/folder")!.mtime).toBe(5n);
  });
});

describe("open intent on create", () => {
  function statusFlags(fs: TestVfs, handle: FileHandle): number {
    const fd = BigInt(kernelFd(fs, handle));
    const reply = fs.client.invokeSync(VfsOpcode.FCNTL_FD, FcntlFdCmd.F_GETFL, fd, 0n, 0n);
    expect(reply.errno).toBe(0);
    return Number(reply.res);
  }
  const O_WRONLY = 0x1;
  const O_NONBLOCK = 0x800;
  const O_SYNC = 0x101000;

  test("path_open O_CREAT gives the new file's kernel OFD the requested access and nonblock", () => {
    const fs = testVfs();
    fs.mkdirp("/c");
    const host = createPathOpenHost(fs);
    cleanup.push(() => host.wasi.descriptors.dispose());
    const opened = host.openRaw(3, "c/new", {
      oflags: O_CREAT,
      fdflags: FDFLAG_NONBLOCK,
      base: RIGHT_FD_WRITE,
      inheriting: 0n,
    });
    expect(opened.errno).toBe(0);
    const resource = host.wasi.descriptors.get(opened.fd)?.resource;
    if (resource?.kind !== "file") throw new Error("expected a file descriptor");
    const flags = statusFlags(fs, resource.handle);
    expect(flags & 0b11).toBe(O_WRONLY);
    expect(flags & O_NONBLOCK).toBe(O_NONBLOCK);
    expect(fs.write(resource.handle, [encoder.encode("w")], 0)).toBe(1);
    expect(host.close(opened.fd)).toBe(0);
    expect(decoder.decode(fs.readFile("/c/new"))).toBe("w");
  });

  test("create forwards access, sync and nonblock into the creating open", () => {
    const fs = testVfs();
    fs.mkdirp("/c");
    const root = fs.preopen("/");
    const missing = fs.resolve(root, "c/fresh");
    if (typeof missing === "number" || missing.node !== undefined) throw new Error("not missing");
    const created = fs.create(missing, "file", true, {
      access: "write",
      sync: true,
      nonblock: true,
    });
    if (typeof created !== "number") throw new Error(`create failed: ${created.error}`);
    fs.retain(created);
    expect(statusFlags(fs, created)).toBe(O_WRONLY | O_NONBLOCK | O_SYNC);
    fs.release(created);
  });
});

describe("directory cookies stay valid while the directory is open", () => {
  const COUNT = 4200;

  function bigDirectory(): { fs: TestVfs; dir: FileHandle; names: string[] } {
    const fs = testVfs();
    const names = Array.from({ length: COUNT }, (_, i) => `f${String(i).padStart(4, "0")}`);
    fs.mkdirp("/big");
    for (const name of names) fs.writeFile(`/big/${name}`, "");
    const dir = openDirectory(fs, fs.preopen("/"), "big");
    cleanup.push(() => fs.release(dir));
    return { fs, dir, names };
  }

  test("one large read past 4,096 entries keeps every cookie it returned", () => {
    const { fs, dir, names } = bigDirectory();
    const all = parseDirents(fs.readdirPage(dir, 0n, 1 << 20));
    expect(all.map((e) => e.name)).toEqual([".", ".."].concat(names));
    const second = all[3]!;
    const resumed = readAllDirents(fs, dir, 4096, second.cookie);
    expect(resumed.map((e) => e.name)).toEqual(names.slice(2));
    expect(parseDirents(fs.readdirPage(dir, all[all.length - 1]!.cookie, 4096))).toEqual([]);
  });

  test("a saved early position resumes after reading past 4,100 entries", () => {
    const { fs, dir, names } = bigDirectory();
    const head = parseDirents(fs.readdirPage(dir, 0n, 200));
    const saved = head[head.length - 1]!;
    const index = names.indexOf(saved.name);
    expect(index).toBeGreaterThanOrEqual(0);
    const rest = readAllDirents(fs, dir, 4096, saved.cookie);
    expect(rest.length).toBeGreaterThan(4100);
    const again = readAllDirents(fs, dir, 4096, saved.cookie);
    expect(again.map((e) => e.name)).toEqual(names.slice(index + 1));
  });

  test("rescanning from cookie 0 reuses each entry's cookie", () => {
    const { fs, dir } = bigDirectory();
    const first = readAllDirents(fs, dir, 2048);
    const second = readAllDirents(fs, dir, 3000);
    expect(second).toEqual(first);
    expect(new Set(first.map((e) => e.cookie)).size).toBe(COUNT + 2);
  });
});

describe("trailing-slash metadata mutations are atomic", () => {
  async function engineWithEntries() {
    const budget = new TmpfsBudget(1 << 20);
    const engine = new VfsEngine({ tmpfsBudget: budget });
    const driver = new TmpfsDriver({ volumeId: "trailing-slash", budget, rootMode: 0o755 });
    await engine.mount({ at: "/", driver, type: "tmpfs" });
    const root = await engine.openRoot("/");
    await root.mkdir("folder");
    const file = await engine.openPath("/regular", { access: "write", create: true, mode: 0o600 });
    await file.close();
    await root.symlink("folder", "victim");
    await root.symlink("regular", "swap");
    return { engine, root };
  }

  /** Replaces `victim -> folder` with `victim -> regular` the moment the operation could race. */
  function racingHost(engine: VfsEngine, root: Awaited<ReturnType<VfsEngine["openRoot"]>>) {
    let swapped = false;
    const swap = async () => {
      if (swapped) return;
      swapped = true;
      await root.rename("swap", "victim");
    };
    const ops = engine.wasiOpsHost();
    const wrap = (parentRoot: object) =>
      new Proxy(parentRoot, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver) as unknown;
          if (typeof value !== "function") return value;
          if (key === "stat")
            return async (...args: unknown[]) => {
              const result = await Reflect.apply(value, target, args);
              await swap();
              return result;
            };
          if (key !== "chmod" && key !== "setTimes") return value.bind(target);
          return async (...args: unknown[]) => {
            await swap();
            return Reflect.apply(value, target, args);
          };
        },
      });
    const wrappedOps = Object.create(ops) as typeof ops;
    wrappedOps.openParentRoot = async (...args) => {
      const parent = await ops.openParentRoot(...args);
      return { ...parent, parentRoot: wrap(parent.parentRoot) as typeof parent.parentRoot };
    };
    const host = {
      engine: { wasiOpsHost: () => wrappedOps },
      processTable: {
        withCwdRef: (_pid: number, fn: (cwd: undefined) => unknown) => fn(undefined),
      },
      canAdmit: () => true,
      finishOk() {},
      finishError() {},
      currentNamespaceEpoch: () => 0,
      getPayloadView: () => new Uint8Array(4096),
      bumpNamespaceEpoch() {},
    } as unknown as Phase2DispatchHost;
    return host;
  }

  test.each([
    ["chmod", VfsOpcode.CHMOD_AT, 0, 0o644n, 0n],
    ["setTimes", VfsOpcode.SET_TIMES_AT, 1 << 3, 0n, 5n],
  ])("%s on `victim/` never lands on the file a racing rename put there", async (...row) => {
    const [, opcode, flags, arg1, arg2] = row;
    const { engine, root } = await engineWithEntries();
    const before = await root.stat("regular");
    const request = {
      opcode,
      flags,
      arg0: -1n,
      arg1,
      arg2,
      payload: encodePathBytes("/victim/"),
      caller: ROOT_CALLER,
    };
    await expect(dispatchWasiOp(racingHost(engine, root), 1, request)).rejects.toMatchObject({
      errno: Errno.ENOTDIR,
    });
    const after = await root.stat("regular");
    expect(after.mode).toBe(before.mode);
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });
});

describe("guest spawn lanes are charged to the admitted control grant", () => {
  function admittedGrant() {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(CONTROL_GRANT_BYTES + (1 << 20)),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    });
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
    cleanup.push(() => reservations.dispose());
    const ticket = reservations.admit({
      pid: 2,
      executable: "/bin/guest",
      guest: { kind: "declared", memories: [] },
      group: "none",
      connection: false,
      controls: true,
    });
    const launched = ticket.launched();
    if (ticket.control.kind !== "bounded") throw new Error("expected a bounded control grant");
    const grant = ticket.control;
    const receipts: SharedArrayBuffer[] = [];
    const allocateShared = createSharedControlAllocator(grant, (buffer) => {
      receipts.push(buffer);
      launched.controlAllocated(buffer);
    });
    return { reservations, launched, grant, receipts, allocateShared };
  }

  function guestBindings(allocateShared: (length: number) => SharedArrayBuffer) {
    const lane = connectTestVfsIdentity(createTestVfsIdentity());
    const fs = new VfsRuntimeClient(lane.client);
    cleanup.push(() => {
      fs.dispose();
      lane.dispose();
    });
    const identities = new ProcessIdentityAllocator();
    const pid = identities.pid();
    const transport = createWorkerProcessTransport({
      pid,
      job: identities.job(),
      identity: identities.buffer,
    });
    const registry = new PipePublicationRegistry({
      processCapacity: 4,
      cellsPerProcess: 1,
      maxCells: 4,
    });
    registry.registerProcess(pid);
    transport.data = { filesystem: lane.client, pipeRegistry: registry.handle() };
    const wasi = { descriptors: new DescriptorTable() };
    cleanup.push(() => wasi.descriptors.dispose());
    const options = processBindingOptions(
      {
        fs,
        transport,
        wasi: wasi as never,
        executor: {},
        discardedStdio: [],
        hostOutput: undefined,
        output: (_type, data) => data.length,
        cancellation: new AbortController(),
        allocateShared,
        postMessage() {},
        checkActive() {},
        checkIoActive() {},
        onExecCommit() {},
        onThreadSpawn() {},
      },
      {
        WorkerPipeHost,
        createFilesystemDescriptorCodec,
        createProcessFilesystemIdentity: createProcessVfsIdentity,
        createRuntimeTerminalCodec,
        workerProcessPipeRegistry,
      },
    );
    return { fs, options, identities, pid };
  }

  function childLane(transfer: WorkerSpawnTransfer): SharedArrayBuffer {
    return (transfer.data as { filesystem: VfsIdentity }).filesystem.sab;
  }

  test("a child's lane comes out of the grant and is reported to the ledger", () => {
    const { reservations, launched, grant, receipts, allocateShared } = admittedGrant();
    const { options, identities } = guestBindings(allocateShared);
    const charged = reservations.snapshot();
    expect(charged.holders).toContainEqual(
      expect.objectContaining({ label: "guest-control", declaredBytes: CONTROL_GRANT_BYTES }),
    );

    const spawn = options.prepareSpawn!(identities.pid());
    expect(childLane(spawn).byteLength).toBe(VFS_LANE_BYTES);
    expect(receipts).toContain(childLane(spawn));
    expect(consumedControlBytes(grant)).toBe(VFS_LANE_BYTES);
    // The page stages an exec successor's lane from its own reservation, never from the grant.
    const exec = options.prepareExec!([]);
    expect(exec.data).not.toHaveProperty("filesystem");
    expect(receipts).toHaveLength(1);
    expect(consumedControlBytes(grant)).toBe(VFS_LANE_BYTES);
    expect(reservations.snapshot().reservedBytes).toBe(charged.reservedBytes);
    spawn.cancel?.();

    launched.stopped();
    expect(reservations.snapshot().debtBytes).toBe(VFS_LANE_BYTES);
  });

  test("spawn is refused when the grant cannot fit another lane, and exec needs none", () => {
    const { grant, receipts, allocateShared } = admittedGrant();
    const { fs, options, identities } = guestBindings(allocateShared);
    Atomics.store(
      new BigInt64Array(grant.state),
      0,
      BigInt(CONTROL_GRANT_BYTES - VFS_LANE_BYTES + 1),
    );
    const counter = new Int32Array(fs.connection.allocator);
    const nextLane = Atomics.load(counter, 0);
    const refused = (prepare: () => unknown) => {
      try {
        prepare();
      } catch (error) {
        return error;
      }
      throw new Error("expected a refusal");
    };
    const error = refused(() => options.prepareSpawn!(identities.pid()));
    expect(error).toBeInstanceOf(ProcessError);
    expect((error as ProcessError).errno).toBe(ProcessErrno.NOMEM);
    expect(options.prepareExec!([]).data).not.toHaveProperty("filesystem");
    expect(receipts).toEqual([]);
    expect(Atomics.load(counter, 0)).toBe(nextLane);
  });

  test("partial readdirPage calls close driver cursors and never exhaust EMFILE", async () => {
    const fs = testVfs();
    await fs.mkdirp("/many");
    for (let i = 0; i < 40; i++) {
      await fs.writeFile(`/many/f${String(i).padStart(3, "0")}`, encoder.encode("x"));
    }
    const dir = fs.preopen("/many");
    try {
      for (let i = 0; i < 300; i++) {
        const page = fs.readdirPage(dir, 2n, 64);
        expect(page.byteLength).toBeGreaterThan(0);
      }
    } finally {
      fs.release(dir);
    }
  });
});

describe("cooperative resolution edge cases", () => {
  function coop(
    fs: TestVfs,
    root: FileHandle,
    path: string,
    expectedAlias: number | null = null,
    machineId = true,
  ) {
    const lease = fs.resolveCooperative(root, path, true, { expectedAlias, machineId });
    if (typeof lease === "number") return lease;
    try {
      return lease.result;
    } finally {
      lease.release();
    }
  }

  test("execute-only /dev and parent directories permit cooperative opens without read permission", () => {
    const fs = testVfs();
    fs.mkdirp("/dev");
    fs.mkdirp("/exec-only");
    fs.writeFile("/exec-only/secret.txt", "readable");
    fs.mkdirp("/wx-only");
    const root = fs.preopen("/");
    const dev = fs.resolve(root, "dev", false, true);
    const execOnly = fs.resolve(root, "exec-only", false, true);
    const wxOnly = fs.resolve(root, "wx-only", false, true);
    if (
      typeof dev === "number" ||
      dev.node === undefined ||
      typeof execOnly === "number" ||
      execOnly.node === undefined ||
      typeof wxOnly === "number" ||
      wxOnly.node === undefined
    ) {
      throw new Error("missing test directories");
    }
    expect(fs.setMode(dev.node, 0o100)).toBe(0);
    expect(fs.setMode(execOnly.node, 0o100)).toBe(0);
    expect(fs.setMode(wxOnly.node, 0o300)).toBe(0);
    expect(coop(fs, root, "dev/stdout", 1)).toEqual({ kind: "alias", logical: 1 });
    expect(coop(fs, root, "dev/null", null)).toEqual({ kind: "null" });

    // Opening a readable file inside an execute-only (0o100) parent must succeed via cooperative lease.
    const readableLease = fs.resolveCooperative(root, "exec-only/secret.txt", true, {
      expectedAlias: null,
      machineId: false,
    });
    if (typeof readableLease === "number") {
      throw new Error(`expected inode lease, got errno ${readableLease}`);
    }
    try {
      expect(readableLease.result.kind).toBe("inode");
      if (readableLease.result.kind !== "inode" || readableLease.result.node === undefined) {
        throw new Error("missing readable file node");
      }
      const buf = new Uint8Array(16);
      const n = fs.read(readableLease.result.node, [buf], 0);
      expect(new TextDecoder().decode(buf.subarray(0, n))).toBe("readable");
    } finally {
      readableLease.release();
    }

    // Creating a file inside a write+execute (0o300, no read) parent pins the resolved directory
    // inode across a rename + replacement between lookup and create.
    const createLease = fs.resolveCooperative(root, "wx-only/created.txt", true, {
      expectedAlias: null,
      machineId: false,
    });
    if (typeof createLease === "number") {
      throw new Error(`expected missing-entry lease, got errno ${createLease}`);
    }
    try {
      expect(createLease.result.kind).toBe("inode");
      if (createLease.result.kind !== "inode") throw new Error("expected inode result");
      // Rename the original 0o300 directory away and place a fresh replacement at `/wx-only`.
      const srcDir = fs.resolve(root, "wx-only", false, true);
      const dstDir = fs.resolve(root, "wx-moved", false, true);
      if (typeof srcDir === "number" || typeof dstDir === "number") {
        throw new Error("resolve rename targets");
      }
      expect(fs.rename(srcDir, dstDir)).toBe(0);
      fs.mkdirp("/wx-only");
      const created = fs.create(createLease.result, "file", true);
      expect(typeof created).toBe("number");
      if (typeof created === "number") fs.release(created);
      // The new file must land in the original moved directory inode, not the replacement.
      const inOriginal = fs.resolve(root, "wx-moved/created.txt", false, true);
      expect(typeof inOriginal !== "number" && inOriginal.node !== undefined).toBe(true);
      const inReplacement = fs.resolve(root, "wx-only/created.txt", false, true);
      expect(typeof inReplacement !== "number" && inReplacement.node === undefined).toBe(true);
    } finally {
      createLease.release();
    }

    expect(fs.setMode(dev.node, 0o600)).toBe(0);
    expect(coop(fs, root, "dev/stdout", 1)).toBe(2);
    expect(fs.setMode(execOnly.node, 0o600)).toBe(0);
    expect(coop(fs, root, "exec-only/secret.txt", null)).toBe(2);
  });

  test("deep 96-directory descent and climb back to /dev/null never evicts ancestors", () => {
    const fs = testVfs();
    const parts = Array.from({ length: 96 }, (_, i) => `d${i}`);
    fs.mkdirp(`/${parts.join("/")}`);
    const root = fs.preopen("/");
    const deepPath = parts
      .concat(
        Array.from({ length: 96 }, () => ".."),
        ["dev", "null"],
      )
      .join("/");
    expect(coop(fs, root, deepPath, null)).toEqual({ kind: "null" });
  });

  test("symlink to /dev/stdout rejects child access and /dev/fd symlink does not shadow target dir", () => {
    const fs = testVfs();
    fs.mkdirp("/dev/stdout");
    fs.writeFile("/dev/stdout/child", "blocked");
    fs.mkdirp("/names");
    fs.writeFile("/names/3", "ordinary");
    const root = fs.preopen("/");
    const portableSlot = fs.resolve(root, "portable", false, true);
    if (typeof portableSlot === "number") throw new Error("resolve portable");
    expect(fs.symlink(portableSlot, "/dev/stdout")).toBe(0);
    const devFdSlot = fs.resolve(root, "dev/fd", false, true);
    if (typeof devFdSlot === "number") throw new Error("resolve dev/fd");
    expect(fs.symlink(devFdSlot, "/names")).toBe(0);

    // Direction A: portable -> /dev/stdout must reject child access as ENOTDIR, never open physical child.
    expect(coop(fs, root, "portable/child", null)).toBe(54);
    // Direction B: /dev/fd -> /names must NOT treat /names as a reserved descriptor directory.
    const ordinary = coop(fs, root, "names/3", null);
    expect(
      typeof ordinary === "object" && ordinary.kind === "inode" && ordinary.node !== undefined,
    ).toBe(true);
    expect(coop(fs, root, "dev/fd/3", 3)).toBe(76);
  });

  test("a normal tmpfs /proc/self symlink is never mistaken for procfs", () => {
    const fs = testVfs();
    fs.mkdirp("/proc/17/fd");
    const root = fs.preopen("/");
    const selfSlot = fs.resolve(root, "proc/self", false, true);
    if (typeof selfSlot === "number") throw new Error("resolve proc/self");
    expect(fs.symlink(selfSlot, "17")).toBe(0);
    expect(coop(fs, root, "proc/self/fd/7", 7)).toBe(76);
  });

  test("cooperative O_CREAT pins parent FD before leaf lookup across rename+replacement before retain", () => {
    const fs = testVfs();
    fs.mkdirp("/wx-fast");
    fs.mkdirp("/wx-walk");
    const root = fs.preopen("/");
    const fastDir = fs.resolve(root, "wx-fast", false, true);
    const walkDir = fs.resolve(root, "wx-walk", false, true);
    const linkSlot = fs.resolve(root, "link-to-walk", false, true);
    if (
      typeof fastDir === "number" ||
      fastDir.node === undefined ||
      typeof walkDir === "number" ||
      walkDir.node === undefined ||
      typeof linkSlot === "number"
    ) {
      throw new Error("setup failed");
    }
    expect(fs.setMode(fastDir.node, 0o300)).toBe(0);
    expect(fs.setMode(walkDir.node, 0o300)).toBe(0);
    expect(fs.symlink(linkSlot, "/wx-walk")).toBe(0);

    const runMidLookupSwap = (coopPath: string, origName: string, movedName: string): void => {
      const origResolve = fs.resolve.bind(fs);
      let swapped = false;
      fs.resolve = (dir, rel, follow, rooted) => {
        const res = origResolve(dir, rel, follow, rooted);
        if (!swapped && rel === "created.txt") {
          swapped = true;
          const src = origResolve(root, origName, false, true);
          const dst = origResolve(root, movedName, false, true);
          if (typeof src === "number" || typeof dst === "number") throw new Error("swap resolve");
          expect(fs.rename(src, dst)).toBe(0);
          fs.mkdirp(`/${origName}`);
        }
        return res;
      };
      try {
        const lease = fs.resolveCooperative(root, coopPath, true, {
          expectedAlias: null,
          machineId: false,
        });
        if (typeof lease === "number") throw new Error(`unexpected errno ${lease}`);
        try {
          expect(swapped).toBe(true);
          expect(lease.result.kind).toBe("inode");
          if (lease.result.kind !== "inode") throw new Error("expected inode");
          const created = fs.create(lease.result, "file", true);
          expect(typeof created).toBe("number");
          if (typeof created === "number") fs.release(created);
        } finally {
          lease.release();
        }
      } finally {
        fs.resolve = origResolve;
      }
      expect(exists(fs, root, `${movedName}/created.txt`)).toBe(true);
      expect(exists(fs, root, `${origName}/created.txt`)).toBe(false);
    };

    runMidLookupSwap("wx-fast/created.txt", "wx-fast", "wx-fast-moved");
    runMidLookupSwap("link-to-walk/created.txt", "wx-walk", "wx-walk-moved");
  });

  test("plain OPEN with O_SEARCH denies READDIR_FD on readable dirs and O_SEARCH|O_CREAT never creates files", () => {
    const fs = testVfs();
    fs.mkdirp("/readable-dir");
    fs.writeFile("/readable-dir/child.txt", "ok");
    const root = fs.preopen("/");
    const rootFd = kernelFd(fs, root);

    const openReply = fs.client.invokeSync(
      VfsOpcode.OPEN,
      OpenFlagBit.SEARCH | OpenFlagBit.DIRECTORY,
      0n,
      0n,
      0n,
      encodePathBytes("/readable-dir"),
    );
    expect(openReply.errno).toBe(0);
    const searchFd = Number(openReply.res);
    try {
      const readdirReply = fs.client.invokeSync(VfsOpcode.READDIR_FD, 0, BigInt(searchFd), 0n, 16n);
      expect(readdirReply.errno).toBe(Errno.EACCES);

      const childReply = fs.client.invokeSync(
        VfsOpcode.OPENAT,
        OpenFlagBit.READ,
        BigInt(searchFd),
        0n,
        0n,
        encodePathBytes("child.txt"),
      );
      expect(childReply.errno).toBe(0);
      fs.client.closeFdSync(Number(childReply.res));
    } finally {
      fs.client.closeFdSync(searchFd);
    }

    const createOpen = fs.client.invokeSync(
      VfsOpcode.OPEN,
      OpenFlagBit.SEARCH | OpenFlagBit.CREATE,
      BigInt(0o644),
      0n,
      0n,
      encodePathBytes("/readable-dir/ghost-open.txt"),
    );
    expect(createOpen.errno).toBe(Errno.ENOTDIR);
    expect(exists(fs, root, "readable-dir/ghost-open.txt")).toBe(false);

    const createOpenAt = fs.client.invokeSync(
      VfsOpcode.OPENAT,
      OpenFlagBit.SEARCH | OpenFlagBit.CREATE,
      BigInt(rootFd),
      BigInt(0o644),
      0n,
      encodePathBytes("readable-dir/ghost-openat.txt"),
    );
    expect(createOpenAt.errno).toBe(Errno.ENOTDIR);
    expect(exists(fs, root, "readable-dir/ghost-openat.txt")).toBe(false);
  });
});

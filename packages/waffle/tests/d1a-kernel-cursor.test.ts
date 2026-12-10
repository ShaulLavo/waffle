import { afterEach, expect, test } from "bun:test";
import { DescriptorTable, type Resource } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
} from "../proc/filesystem-codec.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { FD_RIGHT_READ, FD_RIGHT_STAT } from "../vfs/kernel/ofd.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { FcntlLockCmd, OpenFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js";
import { WASI_GRANT_ALL, wasiBaseWithin } from "../vfs/kernel/grant.js";
import { narrowSlotGrant } from "../vfs/transport/slot-description.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  stageTestVfsSuccessor,
} from "./vfs-test-fs.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function track<T>(value: T, dispose: (item: T) => Promise<void> | void): T {
  cleanup.push(() => dispose(value));
  return value;
}

const CHILD_TASK = { taskPid: 2, parentTaskPid: 1 };
const PEER_TASK = { taskPid: 3, parentTaskPid: 1 };

async function openSharedFilePair(path: string, content: string, append = false) {
  const rootIdentity = createTestVfsIdentity();
  const parentConn = track(connectTestVfsIdentity(rootIdentity), (c) => c.dispose());
  const parentFs = track(new VfsRuntimeClient(parentConn.client), (fs) => fs.dispose());
  parentFs.writeFile(path, encoder.encode(content));

  const root = parentFs.preopen("/");
  const resolved = parentFs.resolve(root, path.slice(1), true);
  if (typeof resolved === "number" || resolved.node === undefined) {
    throw new Error(`resolve failed: ${String(resolved)}`);
  }
  const parentHandle = resolved.node;
  parentFs.retain(parentHandle, { access: "readwrite", append });

  const parentTable = track(new DescriptorTable(), (t) => t.dispose());
  const parentFd = parentTable.open(
    { kind: "file", handle: parentHandle, append, fdflags: append ? 1 : 0 },
    RIGHTS_ALL,
    RIGHTS_ALL,
    () => parentFs.release(parentHandle),
  );

  const exporter = createFilesystemDescriptorCodec(parentFs);
  const token = exporter.export(parentTable.get(parentFd)!, 2);
  if (!isFilesystemKernelFdToken(token)) throw new Error("expected filesystem kernel fd token");

  // The child and the peer below are spawned processes with tasks of their own, so their locks
  // conflict; an exec successor would share its source's.
  const { staged, connection: childConn } = await stageTestVfsSuccessor(
    parentFs.connection,
    [token.kernelFd],
    undefined,
    undefined,
    CHILD_TASK,
  );
  track(childConn, (c) => c.dispose());
  staged.publish();
  const childFs = track(new VfsRuntimeClient(childConn.client), (fs) => fs.dispose());
  const childTable = track(new DescriptorTable(), (t) => t.dispose());
  const cloned = structuredClone({ ...token, kernelFd: staged.kernelFds[0]! });
  const childDesc = createFilesystemDescriptorCodec(childFs).import(cloned, 2);
  const childFd = childTable.add(childDesc, {
    rightsBase: RIGHTS_ALL,
    rightsInheriting: RIGHTS_ALL,
  });
  const childRes = childTable.get(childFd)!.resource as Extract<Resource, { kind: "file" }>;
  return {
    parentFs,
    parentHandle,
    parentTable,
    parentFd,
    childFs,
    childHandle: childRes.handle,
    childTable,
    childFd,
    childRes,
    token,
  };
}

function readText(fs: VfsRuntimeClient, handle: number, length: number, offset?: number): string {
  const buf = new Uint8Array(length);
  const n = fs.read(handle, [buf], offset);
  return decoder.decode(buf.subarray(0, Math.max(0, n)));
}

function makeLockAndPollWasi(fs: VfsRuntimeClient) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  cleanup.push(() => wasi.descriptors.dispose());
  const mod = guestModule("wasi_snapshot_preview1", [
    { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
    { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
    { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
    { name: "fd_tell", parameters: ["i32", "i32"] },
    { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_pread", parameters: ["i32", "i32", "i32", "i64", "i32"] },
    { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_pwrite", parameters: ["i32", "i32", "i32", "i64", "i32"] },
    { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
  ]);
  const instance = new WebAssembly.Instance(mod, wasi.imports(mod));
  wasi.start(instance);
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(instance, name)(...args);
  return { wasi, memory, view: () => new DataView(memory.buffer), call };
}

test("I4: cloned kernel OFD shares one kernel cursor across processes with no SharedOffset SAB", async () => {
  const pair = await openSharedFilePair("/shared.txt", "0123456789ABCDEF");
  // No guest SharedOffset SAB exists on the exported descriptor token.
  expect("offset" in pair.token).toBe(false);
  expect(pair.childRes.append).toBe(false);

  // Parent sequential read advances the single kernel cursor to 4.
  expect(readText(pair.parentFs, pair.parentHandle, 4)).toBe("0123");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(4n);
  expect(pair.childFs.seek(pair.childHandle, 0n, "current")).toBe(4n);

  // Child sequential read continues from 4 -> 9; parent immediately observes 9.
  expect(readText(pair.childFs, pair.childHandle, 5)).toBe("45678");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(9n);

  // Child sequential write overwrites at 9..12 -> cursor 12; parent reads from 12..16.
  expect(pair.childFs.write(pair.childHandle, [encoder.encode("xyz")])).toBe(3);
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(12n);
  expect(readText(pair.parentFs, pair.parentHandle, 4)).toBe("CDEF");
  expect(pair.childFs.seek(pair.childHandle, 0n, "current")).toBe(16n);

  // Parent append places bytes at EOF and advances shared kernel cursor to 18.
  const appended = pair.parentFs.append(pair.parentHandle, [encoder.encode("!!")]);
  expect(appended).toEqual({ written: 2, offset: 18 });
  expect(pair.childFs.seek(pair.childHandle, 0n, "current")).toBe(18n);

  // Child seek relative to end moves shared cursor to 15; parent reads the last 3 bytes.
  expect(pair.childFs.seek(pair.childHandle, -3n, "end")).toBe(15n);
  expect(readText(pair.parentFs, pair.parentHandle, 8)).toBe("F!!");
  expect(pair.childFs.seek(pair.childHandle, 0n, "current")).toBe(18n);
});

test("I4: positioned pread/pwrite leaves kernel cursor untouched and sequential read bypasses fileContentCache", async () => {
  const pair = await openSharedFilePair("/cached.txt", "abcdefghij");

  // Advance cursor to 3 via sequential read.
  expect(readText(pair.parentFs, pair.parentHandle, 3)).toBe("abc");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(3n);

  // Positioned read at offset 0 primes VfsWasiFileSystem's fileContentCache for small files.
  expect(readText(pair.parentFs, pair.parentHandle, 10, 0)).toBe("abcdefghij");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(3n);

  // Sequential read MUST bypass fileContentCache, read from cursor 3, and advance cursor to 6.
  expect(readText(pair.parentFs, pair.parentHandle, 3)).toBe("def");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(6n);

  // Positioned write at offset 0 updates content without moving the kernel cursor from 6.
  expect(pair.parentFs.write(pair.parentHandle, [encoder.encode("AB")], 0)).toBe(2);
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(6n);
  expect(readText(pair.parentFs, pair.parentHandle, 4)).toBe("ghij");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(10n);

  // Peer process also sees the exact cursor 10 and updated bytes at 0.
  expect(pair.childFs.seek(pair.childHandle, 0n, "current")).toBe(10n);
  expect(readText(pair.childFs, pair.childHandle, 4, 0)).toBe("ABcd");
});

test("I4: poll_oneoff FD_READ computes remaining bytes from the live kernel cursor", async () => {
  const pair = await openSharedFilePair("/poll.txt", "0123456789");
  const { wasi, view, call } = makeLockAndPollWasi(pair.childFs);
  const fd = wasi.descriptors.open(
    { kind: "file", handle: pair.childHandle, append: false },
    RIGHTS_ALL,
    0n,
  );

  // Advance shared cursor to 6 from the parent process.
  expect(pair.parentFs.seek(pair.parentHandle, 6n, "set")).toBe(6n);

  // Build one EVENTTYPE_FD_READ (1) subscription at offset 64, event output at offset 256.
  const dv = view();
  dv.setBigUint64(64, 0x1234n, true);
  dv.setUint8(72, 1); // EVENTTYPE_FD_READ
  dv.setUint32(80, fd, true);
  expect(call("poll_oneoff", 64, 256, 1, 512)).toBe(0);
  expect(dv.getUint32(512, true)).toBe(1);
  expect(dv.getBigUint64(256, true)).toBe(0x1234n);
  expect(dv.getUint16(264, true)).toBe(0); // errno SUCCESS
  expect(dv.getBigUint64(272, true)).toBe(4n); // 10 - 6 = 4 remaining bytes
});

test("kernel fd_lock SEEK_CUR and SEEK_END resolve atomically against live cursor and file size", async () => {
  const pair = await openSharedFilePair("/locked.txt", "0123456789");
  // Open a third independent process lane to inspect conflicts via F_GETLK.
  const { staged: peerStaged, connection: peerConn } = await stageTestVfsSuccessor(
    pair.parentFs.connection,
    [],
    undefined,
    undefined,
    PEER_TASK,
  );
  track(peerConn, (c) => c.dispose());
  peerStaged.publish();
  const peerFs = track(new VfsRuntimeClient(peerConn.client), (fs) => fs.dispose());
  const peerRoot = peerFs.preopen("/");
  const peerResolved = peerFs.resolve(peerRoot, "locked.txt", true);
  if (typeof peerResolved === "number" || peerResolved.node === undefined) {
    throw new Error("peer resolve failed");
  }
  const peerHandle = peerResolved.node;
  peerFs.retain(peerHandle, { access: "readwrite" });
  cleanup.push(() => peerFs.release(peerHandle));

  // Parent moves the shared kernel cursor to 5.
  expect(pair.parentFs.seek(pair.parentHandle, 5n, "set")).toBe(5n);

  // Child acquires an exclusive lock via SEEK_CUR with negative length (-3 -> [2, 3)).
  expect(
    pair.childFs.locks.setRangeLock(
      pair.childHandle,
      undefined,
      0,
      { type: 1, whence: "current", start: 0n, len: -3n },
      false,
    ),
  ).toBe(0);

  // Peer queries conflict via F_GETLK (SEEK_SET [0, 10)) and observes exact [2, 3).
  const curConflict = peerFs.locks.getRangeLock(peerHandle, undefined, {
    type: 0,
    whence: "set",
    start: 0n,
    len: 10n,
  });
  expect(curConflict).toMatchObject({ type: 1, start: 2, len: 3 });

  // Parent extends the file from 10 to 16 bytes.
  expect(pair.parentFs.append(pair.parentHandle, [encoder.encode("ABCDEF")])).toEqual({
    written: 6,
    offset: 16,
  });

  // Child acquires an exclusive lock via SEEK_END with negative length (-4 -> [12, 4)).
  expect(
    pair.childFs.locks.setRangeLock(
      pair.childHandle,
      undefined,
      0,
      { type: 1, whence: "end", start: 0n, len: -4n },
      false,
    ),
  ).toBe(0);

  // Peer queries via SEEK_END (-6, len 6 -> [10, 6)) and observes conflict at [12, 4).
  const endConflict = peerFs.locks.getRangeLock(peerHandle, undefined, {
    type: 0,
    whence: "end",
    start: -6n,
    len: 6n,
  });
  expect(endConflict).toMatchObject({ type: 1, start: 12, len: 4 });

  // Async fcntlGetLock with SEEK_END also reports the same conflict.
  const asyncConflict = await peerFs.client.fcntlGetLock(peerFs.kernelFd(peerHandle), {
    style: "posix",
    type: "shared",
    whence: "end",
    start: -2n,
    length: 2n,
  });
  expect(asyncConflict).toMatchObject({ type: "exclusive", start: 12n, length: 4n });
});

test("kernel fd_lock rejects negative resolved start (EINVAL), overflow (EOVERFLOW), and invalid whence bits", async () => {
  const pair = await openSharedFilePair("/bounds.txt", "0123456789");
  const kfd = pair.parentFs.kernelFd(pair.parentHandle);
  pair.parentFs.seek(pair.parentHandle, 3n, "set");

  // Negative resolved start via SEEK_CUR -> WASI EINVAL (28).
  expect(
    pair.parentFs.locks.setRangeLock(
      pair.parentHandle,
      undefined,
      0,
      { type: 1, whence: "current", start: -10n, len: 4n },
      false,
    ),
  ).toBe(28);

  // Negative length pulling start below 0 (pos=3 + start=1 + len=-5 -> start=-1) -> EINVAL (28).
  expect(
    pair.parentFs.locks.setRangeLock(
      pair.parentHandle,
      undefined,
      0,
      { type: 1, whence: "current", start: 1n, len: -5n },
      false,
    ),
  ).toBe(28);

  // Overflow past MAX_SAFE_INTEGER -> WASI EOVERFLOW (61).
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  expect(
    pair.parentFs.locks.setRangeLock(
      pair.parentHandle,
      undefined,
      0,
      { type: 1, whence: "current", start: maxSafe, len: 1n },
      false,
    ),
  ).toBe(61);
  expect(
    pair.parentFs.locks.setRangeLock(
      pair.parentHandle,
      undefined,
      0,
      { type: 1, whence: "end", start: maxSafe, len: 0n },
      false,
    ),
  ).toBe(61);

  // getRangeLock returns WASI EINVAL (28) / EOVERFLOW (61) on invalid bounds.
  expect(
    pair.parentFs.locks.getRangeLock(pair.parentHandle, undefined, {
      type: 0,
      whence: "current",
      start: -5n,
      len: 1n,
    }),
  ).toBe(28);
  expect(
    pair.parentFs.locks.getRangeLock(pair.parentHandle, undefined, {
      type: 0,
      whence: "end",
      start: maxSafe,
      len: 1n,
    }),
  ).toBe(61);

  // Raw wire FCNTL_LOCK with invalid whence code (3 << 16) or unknown upper bit (1 << 18) -> EINVAL.
  for (const badFlags of [
    FcntlLockCmd.POSIX_SETLK | (1 << 8) | (3 << 16),
    FcntlLockCmd.POSIX_SETLK | (1 << 8) | (1 << 18),
    FcntlLockCmd.POSIX_GETLK | (0 << 8) | (3 << 16),
  ]) {
    const reply = pair.parentFs.client.invokeSync(
      VfsOpcode.FCNTL_LOCK,
      badFlags,
      BigInt(kfd),
      0n,
      4n,
    );
    expect(reply.errno).toBe(Errno.EINVAL);
  }

  // Async fcntlLock surfaces VfsErrnoError(EOVERFLOW).
  await expect(
    pair.parentFs.client.fcntlLock(kfd, {
      style: "posix",
      type: "exclusive",
      whence: "current",
      start: maxSafe,
      length: 1n,
      wait: false,
    }),
  ).rejects.toThrow(VfsErrnoError);
});

test("kernel OPENAT EMPTY_PATH reopens live and unlinked inodes as independent OFDs and rejects bad flags", async () => {
  const pair = await openSharedFilePair("/reopen.txt", "hello world");
  const kfd = pair.parentFs.kernelFd(pair.parentHandle);

  // Advance source OFD cursor to 6.
  expect(readText(pair.parentFs, pair.parentHandle, 6)).toBe("hello ");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(6n);

  // Unlink the file while open, then reopen via fs.reopen.
  const resolved = pair.parentFs.resolve(pair.parentFs.preopen("/"), "reopen.txt", true);
  if (typeof resolved === "number") throw new Error("resolve failed");
  expect(pair.parentFs.removePath(resolved, false)).toBe(0);

  const reopened = pair.parentFs.reopen(pair.parentHandle, { access: "read" });
  cleanup.push(() => pair.parentFs.release(reopened));

  // Reopened OFD starts at 0 and moves independently of source OFD.
  expect(pair.parentFs.seek(reopened, 0n, "current")).toBe(0n);
  expect(readText(pair.parentFs, reopened, 5)).toBe("hello");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(6n);
  expect(readText(pair.parentFs, pair.parentHandle, 5)).toBe("world");

  // Non-empty path or CREATE/EXCLUSIVE with EMPTY_PATH are rejected with EINVAL.
  const badPath = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ,
    BigInt(kfd),
    0n,
    0n,
    encoder.encode("extra"),
  );
  expect(badPath.errno).toBe(Errno.EINVAL);
  const badCreate = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ | OpenFlagBit.CREATE,
    BigInt(kfd),
    0n,
    0n,
  );
  expect(badCreate.errno).toBe(Errno.EINVAL);
});

test("kernel OPENAT EMPTY_PATH bounds reopen access and rights to the source descriptor", async () => {
  const pair = await openSharedFilePair("/bounded.txt", "keep-me");
  const rootFd = pair.parentFs.kernelFd(pair.parentFs.preopen("/"));

  // Open a read-only kernel fd (FD_RIGHT_READ, no FD_RIGHT_WRITE).
  const roReply = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.READ,
    BigInt(rootFd),
    0n,
    0n,
    encoder.encode("bounded.txt"),
  );
  expect(roReply.errno).toBe(0);
  const roFd = Number(roReply.res);
  cleanup.push(() => pair.parentFs.client.closeFdSync(roFd));

  // Reopening read-only fd for write, readwrite, or truncate MUST fail with EACCES and leave bytes intact.
  for (const flags of [
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.WRITE,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.WRITE | OpenFlagBit.TRUNCATE,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ | OpenFlagBit.WRITE,
  ]) {
    const denied = pair.parentFs.client.invokeSync(VfsOpcode.OPENAT, flags, BigInt(roFd), 0n, 0n);
    expect(denied.errno).toBe(Errno.EACCES);
  }
  expect(readText(pair.parentFs, pair.parentHandle, 16, 0)).toBe("keep-me");

  // Attenuate FD_RIGHT_SEEK off roFd, then reopen for reading: reopened fd keeps FD_RIGHT_SEEK stripped.
  narrowSlotGrant(
    pair.parentFs.client,
    roFd,
    wasiBaseWithin(FD_RIGHT_READ | FD_RIGHT_STAT, false),
    WASI_GRANT_ALL,
    0,
    {
      kernelRights: true,
    },
  );
  const narrowedReply = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ,
    BigInt(roFd),
    0n,
    0n,
  );
  expect(narrowedReply.errno).toBe(0);
  const narrowedFd = Number(narrowedReply.res);
  cleanup.push(() => pair.parentFs.client.closeFdSync(narrowedFd));
  const buf = new Uint8Array(7);
  expect(pair.parentFs.client.readvSync(narrowedFd, [buf])).toBe(7);
  expect(decoder.decode(buf)).toBe("keep-me");
  expect(() => pair.parentFs.client.seekSync(narrowedFd, 0n, "set")).toThrow(VfsErrnoError);

  // Write-only kernel fd refuses EMPTY_PATH | READ, allows EMPTY_PATH | WRITE.
  const woReply = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.WRITE,
    BigInt(rootFd),
    0n,
    0n,
    encoder.encode("bounded.txt"),
  );
  expect(woReply.errno).toBe(0);
  const woFd = Number(woReply.res);
  cleanup.push(() => pair.parentFs.client.closeFdSync(woFd));
  const readDenied = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ,
    BigInt(woFd),
    0n,
    0n,
  );
  expect(readDenied.errno).toBe(Errno.EACCES);
  const writeAllowed = pair.parentFs.client.invokeSync(
    VfsOpcode.OPENAT,
    OpenFlagBit.EMPTY_PATH | OpenFlagBit.WRITE,
    BigInt(woFd),
    0n,
    0n,
  );
  expect(writeAllowed.errno).toBe(0);
  const woReopened = Number(writeAllowed.res);
  cleanup.push(() => pair.parentFs.client.closeFdSync(woReopened));
});

test("I4: inherited descriptors share live O_APPEND and O_NONBLOCK flags across processes", async () => {
  const pair = await openSharedFilePair("/append-shared.txt", "abcd");
  const parentWasi = makeLockAndPollWasi(pair.parentFs);
  const childWasi = makeLockAndPollWasi(pair.childFs);
  const pFd = parentWasi.wasi.descriptors.open(
    { kind: "file", handle: pair.parentHandle, append: false, fdflags: 0 },
    RIGHTS_ALL,
    0n,
  );
  const cFd = childWasi.wasi.descriptors.open(
    { kind: "file", handle: pair.childHandle, append: false, fdflags: 0 },
    RIGHTS_ALL,
    0n,
  );
  const writeWasi = (host: ReturnType<typeof makeLockAndPollWasi>, fd: number, text: string) => {
    const bytes = encoder.encode(text);
    new Uint8Array(host.memory.buffer, 512, bytes.byteLength).set(bytes);
    host.view().setUint32(256, 512, true);
    host.view().setUint32(260, bytes.byteLength, true);
    expect(host.call("fd_write", fd, 256, 1, 264)).toBe(0);
    return host.view().getUint32(264, true);
  };
  const fdstatFlags = (host: ReturnType<typeof makeLockAndPollWasi>, fd: number) => {
    expect(host.call("fd_fdstat_get", fd, 128)).toBe(0);
    return host.view().getUint16(130, true);
  };

  // Parent enables FDFLAG_APPEND | FDFLAG_NONBLOCK (5); child immediately observes and appends at EOF.
  expect(parentWasi.call("fd_fdstat_set_flags", pFd, 5)).toBe(0);
  expect(fdstatFlags(parentWasi, pFd)).toBe(5);
  expect(fdstatFlags(childWasi, cFd)).toBe(5);
  expect(pair.childFs.seek(pair.childHandle, 0n, "set")).toBe(0n);
  expect(writeWasi(childWasi, cFd, "EF")).toBe(2);
  expect(readText(pair.parentFs, pair.parentHandle, 16, 0)).toBe("abcdEF");
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "current")).toBe(6n);

  // Child clears O_APPEND (0); parent immediately observes and writes at offset 0.
  expect(childWasi.call("fd_fdstat_set_flags", cFd, 0)).toBe(0);
  expect(fdstatFlags(parentWasi, pFd)).toBe(0);
  expect(pair.parentFs.seek(pair.parentHandle, 0n, "set")).toBe(0n);
  expect(writeWasi(parentWasi, pFd, "XY")).toBe(2);
  expect(readText(pair.childFs, pair.childHandle, 16, 0)).toBe("XYcdEF");

  // Opening initially with append: true propagates O_APPEND to the kernel OFD and inherited child.
  const appendPair = await openSharedFilePair("/append-initial.txt", "seed", true);
  expect(appendPair.parentFs.getFileFlags(appendPair.parentHandle)).toBe(1);
  expect(appendPair.childFs.getFileFlags(appendPair.childHandle)).toBe(1);
  expect(appendPair.childFs.seek(appendPair.childHandle, 0n, "set")).toBe(0n);
  expect(appendPair.childFs.write(appendPair.childHandle, [encoder.encode("!")])).toBe(1);
  expect(readText(appendPair.parentFs, appendPair.parentHandle, 16, 0)).toBe("seed!");
});

test("newly created kernel OFDs preserve requested access on reopen while honoring inode mode", async () => {
  const rootIdentity = createTestVfsIdentity();
  const conn = track(connectTestVfsIdentity(rootIdentity), (c) => c.dispose());
  const fs = track(new VfsRuntimeClient(conn.client), (client) => client.dispose());
  const root = fs.preopen("/");
  const missingWo = fs.resolve(root, "fresh-wo.txt", true);
  if (typeof missingWo === "number") throw new Error(`resolve failed: ${String(missingWo)}`);
  const createdWo = fs.create(missingWo, "file", true, { access: "write" }, 0o600);
  if (typeof createdWo !== "number") throw new Error(`create failed: ${String(createdWo.error)}`);
  fs.retain(createdWo, { access: "write" });
  cleanup.push(() => fs.release(createdWo));
  expect(fs.write(createdWo, [encoder.encode("written")])).toBe(7);

  // A write-only creating open holds a write-only kernel OFD: reopening for write succeeds,
  // while reopening for read is refused with EACCES (2).
  const reopenedWo = fs.reopen(createdWo, { access: "write" });
  cleanup.push(() => fs.release(reopenedWo));
  expect(fs.write(reopenedWo, [encoder.encode("W")])).toBe(1);
  expect(() => fs.reopen(createdWo, { access: "read" })).toThrow("filesystem errno 2");

  // A read-write creating open on a 0600 file can reopen for reading and observe both writes;
  // changing the inode mode to 0200 denies subsequent read reopens with EACCES (2).
  const missingRw = fs.resolve(root, "fresh-rw.txt", true);
  if (typeof missingRw === "number") throw new Error(`resolve failed: ${String(missingRw)}`);
  const createdRw = fs.create(missingRw, "file", true, { access: "readwrite" }, 0o600);
  if (typeof createdRw !== "number") throw new Error(`create failed: ${String(createdRw.error)}`);
  fs.retain(createdRw, { access: "readwrite" });
  cleanup.push(() => fs.release(createdRw));
  expect(fs.write(createdRw, [encoder.encode("hello")])).toBe(5);
  const reopenedRo = fs.reopen(createdRw, { access: "read" });
  cleanup.push(() => fs.release(reopenedRo));
  expect(readText(fs, reopenedRo, 16)).toBe("hello");
  expect(fs.setMode(createdRw, 0o200)).toBe(0);
  expect(() => fs.reopen(createdRw, { access: "read" })).toThrow("filesystem errno 2");
});

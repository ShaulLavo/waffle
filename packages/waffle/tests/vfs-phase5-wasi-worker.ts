import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READDIR } from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { FILESTAT_BYTES } from "../core/wasi/filestat.js";
import { FT_CHAR } from "../core/wasi/preview1-flags.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { FcntlFdCmd } from "../vfs/transport/lane-layout.js";
import type { CallerContext } from "../vfs/types.js";
import { VfsWasiFileSystem } from "../vfs/wasi/adapter.js";

interface WorkerTestMsg {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly doorbellPort: MessagePort;
  readonly ownerEpoch: number;
  readonly caller: CallerContext;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function wasiCall(wasi: Wasi, name: string): (...args: (number | bigint)[]) => number {
  const text = (value: string) => {
    const bytes = Array.from(enc.encode(value));
    return [bytes.length].concat(bytes);
  };
  const payload = [1].concat(text("wasi_snapshot_preview1"), text(name), [0, 0]);
  const module = new WebAssembly.Module(
    Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, payload.length].concat(payload),
    ),
  );
  return wasi.imports(module).wasi_snapshot_preview1![name] as (
    ...args: (number | bigint)[]
  ) => number;
}

function testBasicFileOps(fs: VfsWasiFileSystem, root: number): void {
  const missing = fs.resolve(root, "hello.txt", true, true);
  assert(typeof missing !== "number" && missing.node === undefined, "Expected missing hello.txt");
  const created = fs.create(missing, "file", true);
  assert(typeof created === "number", "create failed");
  assert(fs.write(created, [enc.encode("hello ")], 0) === 6, "Expected 6 written");
  const appended = fs.append(created, [enc.encode("waffle")]);
  assert(
    typeof appended !== "number" && appended.written === 6 && appended.offset === 12,
    "append failed",
  );
  const buf = new Uint8Array(16);
  const readBytes = fs.read(created, [buf], 0);
  assert(readBytes === 12 && dec.decode(buf.subarray(0, readBytes)) === "hello waffle", "read");
  assert(fs.setMode(created, 0o750) === 0, "setMode failed");
  const st = fs.stat(created);
  assert(st.size === 12 && st.mode === 0o750, "stat mismatch");
  assert(fs.setTimes(created, 1_000_000n, 2_000_000n) === 0, "setTimes failed");
  assert(fs.stat(created).mtime === 2_000_000n, "mtime mismatch");
  assert(fs.resize(created, 5n, true) === 0, "resize failed");
  assert(fs.stat(created).size === 5, "resize size mismatch");
  assert(fs.sync(created) === 0, "sync failed");
  fs.release(created);
}

function testDirsLinksAndProbes(fs: VfsWasiFileSystem, root: number): void {
  const subRes = fs.resolve(root, "sub", true, true);
  assert(typeof subRes !== "number", "resolve sub failed");
  const subDir = fs.create(subRes, "directory", true);
  assert(typeof subDir === "number", "mkdir sub failed");
  fs.retain(subDir);
  const nestedMissing = fs.resolve(subDir, "item.js", true, false);
  assert(typeof nestedMissing !== "number", "resolve item.js failed");
  const nestedFile = fs.create(nestedMissing, "file", true);
  assert(typeof nestedFile === "number", "create item.js failed");
  fs.write(nestedFile, [enc.encode("export default 42;\n")], 0);
  fs.release(nestedFile);

  const linkMissing = fs.resolve(root, "link-item", false, true);
  assert(typeof linkMissing !== "number", "resolve link-item failed");
  assert(fs.symlink(linkMissing, "sub/item.js") === 0, "symlink failed");
  const linkRes = fs.resolve(root, "link-item", false, true);
  assert(typeof linkRes !== "number" && linkRes.node !== undefined, "resolve symlink failed");
  assert(fs.readlink(linkRes.node) === "sub/item.js", "readlink mismatch");
  assert(fs.realpath(root, "link-item", true) === "/sub/item.js", "realpath rooted mismatch");
  assert(fs.realpath(subDir, "item.js", false) === "item.js", "realpath confined mismatch");

  const probePaths = ["miss1.ts", "miss2.tsx", "sub/item.js", "miss3.mjs"];
  assert(fs.probe(root, probePaths, "file", true) === 2, "probe cold mismatch");
  assert(fs.probe(root, probePaths, "file", true) === 2, "probe warm mismatch");
  assert(fs.probe(root, ["hello.txt", "sub"], "directory", true) === 1, "dir probe mismatch");
  // A directory probe must not cache a synthetic /etc file as missing for a later file probe.
  assert(fs.probe(root, ["etc/hosts"], "directory", true) === -1, "synthetic dir probe");
  assert(fs.probe(root, ["etc/hosts"], "file", true) === 0, "synthetic file probe after dir probe");

  const entries = fs.readdir(subDir);
  assert(entries.length === 1 && entries[0]!.name === "item.js", "readdir mismatch");
  assert(fs.readdirPage(subDir, 0n, 4096).byteLength >= 24 * 3, "readdirPage too short");
  fs.release(subDir);
}

function testWasiPreview1AndLinks(
  fs: VfsWasiFileSystem,
  root: number,
): {
  readonly wasiSize: number;
  readonly text: string;
} {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const wasi = new Wasi({
    fs,
    args: ["test"],
    env: {},
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  wasi.bindMemory(memory);
  const mem = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const pathBytes = enc.encode("sub/item.js");
  mem.set(pathBytes, 1024);
  const p1 = {
    path_filestat_get: wasiCall(wasi, "path_filestat_get"),
    path_open: wasiCall(wasi, "path_open"),
    fd_read: wasiCall(wasi, "fd_read"),
    fd_close: wasiCall(wasi, "fd_close"),
  };
  assert(p1.path_filestat_get(3, 1, 1024, pathBytes.byteLength, 2048) === 0, "filestat failed");
  const wasiSize = dv.getBigUint64(2048 + 32, true);
  assert(wasiSize === 19n, "WASI filestat size mismatch");

  assert(p1.path_open(3, 1, 1024, pathBytes.byteLength, 0, 2n, 0n, 0, 3072) === 0, "open failed");
  const openedFd = dv.getUint32(3072, true);
  dv.setUint32(3100, 4096, true);
  dv.setUint32(3104, 64, true);
  assert(p1.fd_read(openedFd, 3100, 1, 3108) === 0, "fd_read failed");
  const nread = dv.getUint32(3108, true);
  const text = dec.decode(mem.subarray(4096, 4096 + nread));
  assert(text === "export default 42;\n", "WASI fd_read text mismatch");
  assert(p1.fd_close(openedFd) === 0, "WASI fd_close failed");

  const hardlinkDst = fs.resolve(root, "sub/item-copy.js", false, true);
  const hardlinkSrc = fs.resolve(root, "sub/item.js", false, true);
  assert(typeof hardlinkDst !== "number" && typeof hardlinkSrc !== "number", "resolve link");
  assert(fs.link(hardlinkSrc, hardlinkDst) === 0, "link failed");
  const renameDst = fs.resolve(root, "sub/item-moved.js", false, true);
  const renameSrc = fs.resolve(root, "sub/item-copy.js", false, true);
  assert(typeof renameDst !== "number" && typeof renameSrc !== "number", "resolve rename");
  assert(fs.rename(renameSrc, renameDst) === 0, "rename failed");
  const unlinkTarget = fs.resolve(root, "sub/item-moved.js", false, true);
  assert(typeof unlinkTarget !== "number", "resolve unlink");
  assert(fs.removePath(unlinkTarget, false) === 0, "unlink failed");
  return { wasiSize: Number(wasiSize), text };
}

function testCooperativeSocketsWatchesAndHandles(fs: VfsWasiFileSystem, root: number): void {
  const nullLease = fs.resolveCooperative(root, "dev/null", true, {
    expectedAlias: null,
    machineId: true,
  });
  assert(typeof nullLease !== "number" && nullLease.result.kind === "null", "dev/null failed");
  nullLease.release();

  const midLease = fs.resolveCooperative(root, "etc/machine-id", true, {
    expectedAlias: null,
    machineId: true,
  });
  assert(
    typeof midLease !== "number" &&
      midLease.result.kind === "synthetic-file" &&
      midLease.result.file === "machine-id",
    "machine-id",
  );
  midLease.release();

  // The cooperative path serves the whole /etc table, and machine-id only on a root with an id.
  const hostsLease = fs.resolveCooperative(root, "etc/hosts", true, {
    expectedAlias: null,
    machineId: false,
  });
  assert(
    typeof hostsLease !== "number" &&
      hostsLease.result.kind === "synthetic-file" &&
      hostsLease.result.file === "hosts",
    "hosts",
  );
  hostsLease.release();
  const noIdLease = fs.resolveCooperative(root, "etc/machine-id", true, {
    expectedAlias: null,
    machineId: false,
  });
  assert(
    typeof noIdLease === "number" || noIdLease.result.kind !== "synthetic-file",
    "machine-id without an id",
  );
  if (typeof noIdLease !== "number") noIdLease.release();

  const aliasLease = fs.resolveCooperative(root, "dev/fd/7", true, {
    expectedAlias: 7,
    machineId: false,
  });
  assert(
    typeof aliasLease !== "number" &&
      aliasLease.result.kind === "alias" &&
      aliasLease.result.logical === 7,
    "dev/fd/7 failed",
  );
  aliasLease.release();

  const stdoutLease = fs.resolveCooperative(root, "dev/stdout", true, {
    expectedAlias: 1,
    machineId: false,
  });
  assert(
    typeof stdoutLease !== "number" &&
      stdoutLease.result.kind === "alias" &&
      stdoutLease.result.logical === 1,
    "dev/stdout failed",
  );
  stdoutLease.release();

  assert(
    fs.resolveCooperative(root, "/dev/null", true, { expectedAlias: null, machineId: true }) === 76,
    "absolute cooperative path must fail ENOTCAPABLE",
  );

  const sock = fs.bindSocket(root, "test.sock", 1);
  assert(!("error" in sock), "bindSocket failed");
  const conn = fs.connectSocket(root, "test.sock");
  assert(!("error" in conn) && conn.ino === sock.ino, "connectSocket failed");
  assert(fs.unbindSocket(sock, "test.sock", 1, true) === 0, "unbindSocket failed");

  // A Wasi table owns every slot it holds when it is disposed, as at exit, so the directory this
  // watch names is opened after the guest tables above are gone.
  const subRes = fs.resolve(root, "sub", true, true);
  assert(typeof subRes !== "number" && subRes.node !== undefined, "resolve sub for watch");
  fs.retain(subRes.node);
  const watchId = fs.watches.open(subRes.node, true, 0);
  const seqBefore = Atomics.load(fs.watches.cells, 3);
  fs.writeFile("/sub/watched.txt", enc.encode("watch-me"));
  Atomics.wait(fs.watches.cells, 3, seqBefore, 2000);
  const batch = fs.watches.read(watchId);
  assert(batch.kind === "events" && batch.events.length > 0, "watch read failed");
  fs.watches.close(watchId);
  fs.release(subRes.node);

  const expRes = fs.resolve(root, "sub/watched.txt", true, true);
  assert(typeof expRes !== "number" && expRes.node !== undefined, "resolve watched.txt failed");
  fs.retain(expRes.node);
  // A kernel fd already in this process's table, as a page clone leaves one, is adopted as a handle.
  const cloned = Number(fs.client.fcntlFdSync(fs.kernelFd(expRes.node), FcntlFdCmd.F_DUPFD));
  const imported = fs.adoptKernelFd(cloned, "file");
  assert(fs.kernelFd(imported) === cloned, "adopted kernel fd");
  const impBuf = new Uint8Array(16);
  const impRead = fs.read(imported, [impBuf], 0);
  assert(impRead === 8 && dec.decode(impBuf.subarray(0, impRead)) === "watch-me", "imported read");
  fs.release(imported);
  fs.release(expRes.node);
}

/** As on Linux, stat and readdir report every devfs device as a character device. */
function testDevfsCharacterDevices(fs: VfsWasiFileSystem): void {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const wasi = new Wasi({
    fs,
    args: ["test"],
    env: {},
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  wasi.bindMemory(memory);
  const mem = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const pathFilestatGet = wasiCall(wasi, "path_filestat_get");
  const pathOpen = wasiCall(wasi, "path_open");
  const fdReaddir = wasiCall(wasi, "fd_readdir");
  const fdFilestatGet = wasiCall(wasi, "fd_filestat_get");
  const fdClose = wasiCall(wasi, "fd_close");
  const devices = ["null", "zero", "urandom", "tty", "ptmx"];
  for (const name of devices) {
    const raw = enc.encode(`dev/${name}`);
    mem.set(raw, 1024);
    assert(pathFilestatGet(3, 1, 1024, raw.byteLength, 2048) === 0, `stat dev/${name}`);
    assert(dv.getUint8(2048 + 16) === FT_CHAR, `stat dev/${name} is not a character device`);
  }
  // fstat of an opened device agrees; null opens as a device stream, zero and urandom as files.
  for (const name of ["null", "zero", "urandom"]) {
    const raw = enc.encode(`dev/${name}`);
    mem.set(raw, 1024);
    const rights = RIGHT_FD_FILESTAT_GET;
    assert(pathOpen(3, 1, 1024, raw.byteLength, 0, rights, 0n, 0, 3072) === 0, `open dev/${name}`);
    const device = dv.getUint32(3072, true);
    assert(fdFilestatGet(device, 2048) === 0, `fstat dev/${name}`);
    assert(dv.getUint8(2048 + 16) === FT_CHAR, `fstat dev/${name} is not a character device`);
    assert(fdClose(device) === 0, `close dev/${name}`);
  }
  const dir = enc.encode("dev");
  mem.set(dir, 1024);
  assert(pathOpen(3, 1, 1024, dir.byteLength, 2, RIGHT_FD_READDIR, 0n, 0, 3072) === 0, "open dev");
  const fd = dv.getUint32(3072, true);
  assert(fdReaddir(fd, 8192, 8192, 0n, 3076) === 0, "readdir dev");
  const used = dv.getUint32(3076, true);
  const types = new Map<string, number>();
  for (let at = 8192; at + 24 <= 8192 + used;) {
    const length = dv.getUint32(at + 16, true);
    types.set(dec.decode(mem.subarray(at + 24, at + 24 + length)), dv.getUint8(at + 20));
    at += 24 + length;
  }
  for (const name of devices) {
    assert(types.get(name) === FT_CHAR, `dirent dev/${name} is not a character device`);
  }
  assert(fdClose(fd) === 0, "close dev");
}

function testMountedDescriptorAliasesAndCooperative(fs: VfsWasiFileSystem, root: number): void {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const memory = new WebAssembly.Memory({ initial: 1 });
  const wasi = new Wasi({
    fs,
    args: ["test"],
    env: {},
    preopens: { "/": "/" },
    stdout(bytes) {
      stdoutChunks.push(dec.decode(bytes));
    },
    stderr(bytes) {
      stderrChunks.push(dec.decode(bytes));
    },
    sleep() {},
  });
  wasi.bindMemory(memory);
  const mem = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const p1 = {
    path_open: wasiCall(wasi, "path_open"),
    path_filestat_get: wasiCall(wasi, "path_filestat_get"),
    fd_filestat_get: wasiCall(wasi, "fd_filestat_get"),
    fd_read: wasiCall(wasi, "fd_read"),
    fd_write: wasiCall(wasi, "fd_write"),
    fd_close: wasiCall(wasi, "fd_close"),
  };
  const openAt = (path: string, rights: bigint) => {
    const raw = enc.encode(path);
    mem.set(raw, 1024);
    assert(p1.path_open(3, 1, 1024, raw.byteLength, 0, rights, 0n, 0, 3072) === 0, `open ${path}`);
    return dv.getUint32(3072, true);
  };
  const readAll = (fd: number) => {
    dv.setUint32(3100, 4096, true);
    dv.setUint32(3104, 256, true);
    assert(p1.fd_read(fd, 3100, 1, 3108) === 0, `fd_read ${fd}`);
    const n = dv.getUint32(3108, true);
    return dec.decode(mem.subarray(4096, 4096 + n));
  };
  const writeText = (fd: number, text: string) => {
    const raw = enc.encode(text);
    mem.set(raw, 4096);
    dv.setUint32(3100, 4096, true);
    dv.setUint32(3104, raw.byteLength, true);
    assert(p1.fd_write(fd, 3100, 1, 3108) === 0, `fd_write ${fd}`);
  };

  const filestat = (result: number, what: string) => {
    assert(result === 0, what);
    return Array.from(mem.subarray(3200, 3200 + FILESTAT_BYTES)).join(",");
  };
  const statAt = (path: string) => {
    const raw = enc.encode(path);
    mem.set(raw, 1024);
    return filestat(p1.path_filestat_get(3, 1, 1024, raw.byteLength, 3200), `stat ${path}`);
  };
  const fstat = (fd: number) => filestat(p1.fd_filestat_get(fd, 3200), `fstat ${fd}`);

  // Reopen an open file via mounted /proc/self/fd/N and /dev/fd/N with independent offsets.
  const sourceFd = openAt("sub/item.js", 2n | RIGHT_FD_FILESTAT_GET);
  // Following a descriptor name reaches the open file, as Linux's magic links do.
  const followed = [
    [`proc/self/fd/${sourceFd}`, sourceFd],
    [`dev/fd/${sourceFd}`, sourceFd],
    ["dev/stdin", 0],
    ["dev/stdout", 1],
  ] as const;
  for (const [path, fd] of followed) {
    assert(statAt(path) === fstat(fd), `stat ${path} differs from fstat ${fd}`);
  }
  const viaProc = openAt(`proc/self/fd/${sourceFd}`, 2n);
  const viaDev = openAt(`dev//./fd/${sourceFd}`, 2n);
  assert(readAll(viaProc) === "export default 42;\n", "proc/self/fd/N read mismatch");
  assert(readAll(viaDev) === "export default 42;\n", "dev/fd/N read mismatch");
  assert(readAll(sourceFd) === "export default 42;\n", "source fd offset moved");
  assert(
    p1.fd_close(viaProc) === 0 && p1.fd_close(viaDev) === 0 && p1.fd_close(sourceFd) === 0,
    "close",
  );

  // Reopen /dev/stdout, /dev/stderr, /dev/stdin over mounted devfs.
  const outFd = openAt("dev/stdout", 64n);
  const errFd = openAt("dev/stderr", 64n);
  const inFd = openAt("dev/stdin", 2n);
  writeText(outFd, "reopen-out");
  writeText(errFd, "reopen-err");
  assert(stdoutChunks.join("") === "reopen-out", "reopened /dev/stdout write mismatch");
  assert(stderrChunks.join("") === "reopen-err", "reopened /dev/stderr write mismatch");
  assert(
    p1.fd_close(outFd) === 0 && p1.fd_close(errFd) === 0 && p1.fd_close(inFd) === 0,
    "close stdio",
  );

  // Ordinary /proc/self/* files remain readable through mounted procfs.
  const statusFd = openAt("proc/self/status", 2n);
  assert(readAll(statusFd).includes("Pid:"), "proc/self/status read failed");
  assert(p1.fd_close(statusFd) === 0, "close status");

  // Guarded cooperative resolution across mounted devfs & procfs.
  const coop = (path: string, expectedAlias: number | null = null, machineId = true) => {
    const lease = fs.resolveCooperative(root, path, true, { expectedAlias, machineId });
    if (typeof lease === "number") return lease;
    try {
      return lease.result;
    } finally {
      lease.release();
    }
  };
  assert(
    JSON.stringify(coop("dev/stdin", 0)) === JSON.stringify({ kind: "alias", logical: 0 }),
    "coop dev/stdin",
  );
  assert(
    JSON.stringify(coop("dev/stdout", 1)) === JSON.stringify({ kind: "alias", logical: 1 }),
    "coop dev/stdout",
  );
  assert(
    JSON.stringify(coop("dev/stderr", 2)) === JSON.stringify({ kind: "alias", logical: 2 }),
    "coop dev/stderr",
  );
  assert(
    JSON.stringify(coop("dev//./fd/7", 7)) === JSON.stringify({ kind: "alias", logical: 7 }),
    "coop dev//./fd/7",
  );
  assert(
    JSON.stringify(coop("proc/self/fd/7", 7)) === JSON.stringify({ kind: "alias", logical: 7 }),
    "coop proc/self/fd/7",
  );
  assert(
    JSON.stringify(coop("dev/fd/4294967295", 0xffffffff)) ===
      JSON.stringify({ kind: "alias", logical: 0xffffffff }),
    "coop max fd",
  );
  assert(coop("dev/fd/4294967296", null) === 44, "coop overflow fd");
  // As Linux's name_to_int, a leading zero names no descriptor.
  assert(coop("dev/fd/07", null) === 44, "coop dev/fd/07");
  // Under procfs the name is an ordinary missing entry there, never descriptor 7.
  const procZero = coop("proc/self/fd/07", null);
  assert(typeof procZero === "number" || procZero.kind !== "alias", "coop proc/self/fd/07");
  assert(coop("dev/stdout", null) === 76, "coop alias without expected");
  assert(coop("dev/stdout", 2) === 76, "coop alias mismatch");
  assert(coop("dev/stdout/", 1) === 54, "coop trailing slash");
  assert(coop("proc/self/fd/7/", 7) === 54, "coop proc trailing slash");
  assert(coop("sub/../dev/fd/7", null) === 76, "coop traversal null");
  assert(coop("sub/../dev/fd/7", 7) === 76, "coop traversal expected");
  assert(coop("missing/../dev/fd/7", null) === 44, "coop missing parent");
  assert(coop("/dev/stdout", 1) === 76, "coop absolute path");

  const linkSlot = fs.resolve(root, "link-stdout", false, true);
  assert(typeof linkSlot !== "number", "resolve link-stdout");
  assert(fs.symlink(linkSlot, "/dev/stdout") === 0, "symlink link-stdout");
  assert(coop("link-stdout", null) === 76, "coop symlink to alias null");
  assert(coop("link-stdout", 1) === 76, "coop symlink to alias expected");
  const unlinkLink = fs.resolve(root, "link-stdout", false, true);
  assert(typeof unlinkLink !== "number" && fs.removePath(unlinkLink, false) === 0, "unlink link");
  wasi.descriptors.dispose();
}

self.onmessage = (event: MessageEvent<WorkerTestMsg>) => {
  const msg = event.data;
  const client = new VfsGuestClient({
    laneId: msg.laneId,
    sab: msg.sab,
    doorbellPort: msg.doorbellPort,
    ownerEpoch: msg.ownerEpoch,
    caller: msg.caller,
  });
  const fs = new VfsWasiFileSystem(client);
  try {
    const root = fs.preopen("/");
    testBasicFileOps(fs, root);
    testDirsLinksAndProbes(fs, root);
    const { wasiSize, text } = testWasiPreview1AndLinks(fs, root);
    testMountedDescriptorAliasesAndCooperative(fs, root);
    testDevfsCharacterDevices(fs);
    testCooperativeSocketsWatchesAndHandles(fs, root);
    fs.close();
    self.postMessage({ ok: true, wasiSize, text });
  } catch (err) {
    client.close();
    self.postMessage({
      ok: false,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
  }
};

import { Wasi } from "../core/wasi.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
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
  assert(fs.resize(created, 5, true) === 0, "resize failed");
  assert(fs.stat(created).size === 5, "resize size mismatch");
  assert(fs.sync(created) === 0, "sync failed");
  fs.release(created);
}

function testDirsLinksAndProbes(fs: VfsWasiFileSystem, root: number): number {
  const subRes = fs.resolve(root, "sub", true, true);
  assert(typeof subRes !== "number", "resolve sub failed");
  const subDir = fs.create(subRes, "directory", true);
  assert(typeof subDir === "number", "mkdir sub failed");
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

  const entries = fs.readdir(subDir);
  assert(entries.length === 1 && entries[0]!.name === "item.js", "readdir mismatch");
  assert(fs.readdirPage(subDir, 0n, 4096).byteLength >= 24 * 3, "readdirPage too short");
  return subDir;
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

function testCooperativeSocketsWatchesAndHandles(
  fs: VfsWasiFileSystem,
  root: number,
  subDir: number,
): void {
  const nullLease = fs.resolveCooperative(root, "/dev/null", true, {
    expectedAlias: null,
    machineId: true,
  });
  assert(typeof nullLease !== "number" && nullLease.result.kind === "null", "/dev/null failed");
  nullLease.release();

  const midLease = fs.resolveCooperative(root, "/etc/machine-id", true, {
    expectedAlias: null,
    machineId: true,
  });
  assert(typeof midLease !== "number" && midLease.result.kind === "machine-id", "machine-id");
  midLease.release();

  const aliasLease = fs.resolveCooperative(root, "/dev/fd/7", true, {
    expectedAlias: 7,
    machineId: false,
  });
  assert(
    typeof aliasLease !== "number" &&
      aliasLease.result.kind === "alias" &&
      aliasLease.result.logical === 7,
    "/dev/fd/7 failed",
  );
  aliasLease.release();

  const sock = fs.bindSocket(root, "test.sock", 1);
  assert(!("error" in sock), "bindSocket failed");
  const conn = fs.connectSocket(root, "test.sock");
  assert(!("error" in conn) && conn.ino === sock.ino, "connectSocket failed");
  assert(fs.unbindSocket(sock, "test.sock", 1, true) === 0, "unbindSocket failed");

  const watchId = fs.watches.open(subDir, true);
  const seqBefore = Atomics.load(fs.watches.cells, 3);
  fs.writeFile("/sub/watched.txt", enc.encode("watch-me"));
  Atomics.wait(fs.watches.cells, 3, seqBefore, 2000);
  const batch = fs.watches.read(watchId);
  assert(batch.kind === "events" && batch.events.length > 0, "watch read failed");
  fs.watches.close(watchId);

  const expRes = fs.resolve(root, "sub/watched.txt", true, true);
  assert(typeof expRes !== "number" && expRes.node !== undefined, "resolve watched.txt failed");
  fs.retain(expRes.node);
  const token = fs.exportHandle(expRes.node);
  const imported = fs.importHandle(token, "file");
  const impBuf = new Uint8Array(16);
  const impRead = fs.read(imported, [impBuf], 0);
  assert(impRead === 8 && dec.decode(impBuf.subarray(0, impRead)) === "watch-me", "imported read");
  fs.discardHandle(fs.exportHandle(imported));
  fs.release(imported);
  fs.release(expRes.node);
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
    const subDir = testDirsLinksAndProbes(fs, root);
    const { wasiSize, text } = testWasiPreview1AndLinks(fs, root);
    testCooperativeSocketsWatchesAndHandles(fs, root, subDir);
    fs.release(subDir);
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

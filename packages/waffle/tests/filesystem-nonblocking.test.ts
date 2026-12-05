import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { F_WRLCK, LOCK_EX, LOCK_NB } from "../core/filesystem.js";
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { FaultingMemoryDisk, type ExtentDisk } from "../vfs/diskfs/disk.js";
import type { BlockAddress } from "../vfs/diskfs/format.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { KernelProcessTable } from "../vfs/kernel/index.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { atomicHost } from "./fixtures/wasi-atomic-host";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
});
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: Uint8Array) => new TextDecoder().decode(value);
const EVENTTYPE_FD_READ = 1;
const EVENTTYPE_FD_WRITE = 2;

async function pageFixture() {
  const filesystem = new SharedFilesystem({ storage: "memory" });
  await filesystem.ready();
  await filesystem.writeFile("/file", new Uint8Array([65, 66, 67, 68]));
  const clients: VfsRuntimeClient[] = [];
  cleanups.push(async () => {
    for (const client of clients) client.dispose();
    await filesystem.dispose();
  });
  const client = () => {
    const created = new VfsRuntimeClient(filesystem.fork());
    clients.push(created);
    return created;
  };
  return { filesystem, client };
}

/** Another process takes every advisory lock it can on `/file`. */
function holdAllLocks(holder: VfsRuntimeClient): void {
  const root = holder.preopen("/");
  const path = holder.resolve(root, "file");
  if (typeof path === "number" || path.node === undefined) throw new Error("missing /file");
  holder.retain(path.node);
  expect(holder.locks.flock(path.node, "holder", LOCK_EX | LOCK_NB)).toBe(0);
  const range = { type: F_WRLCK, start: 0, len: 0 } as const;
  expect(holder.locks.setRangeLock(path.node, undefined, 1, range, false)).toBe(0);
}

async function errnoOf(action: Promise<unknown>): Promise<number> {
  try {
    await action;
    return 0;
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno;
    throw error;
  }
}

/** Write a 2 MiB file on a persistent volume, then mount the volume cold from its durable image. */
async function coldVolume(failReads?: { active: boolean }) {
  const disk = new FaultingMemoryDisk();
  const writer = await DiskfsDriver.open(disk, { formatIfEmpty: true });
  const warm = new VfsEngine();
  await warm.mount({ at: "/", driver: writer });
  const warmRoot = await warm.openRoot("/");
  const payload = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < payload.length; i += 4096) payload.fill((i >> 12) & 0xff, i, i + 4096);
  const file = await warmRoot.open("file", { access: "write", create: true });
  await file.write(payload);
  await file.close();
  await warmRoot.sync();
  await warmRoot.close();
  await writer.release();

  const cold = disk.cloneAfterCrash();
  const faulty: ExtentDisk = new Proxy(cold, {
    get(target, property) {
      if (property === "read" && failReads) {
        return async (address: BlockAddress, into: Uint8Array) => {
          if (failReads.active) throw new VfsErrnoError(Errno.EIO, "Injected storage read failure");
          return target.read(address, into);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const driver = await DiskfsDriver.open(faulty);
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  const processTable = new KernelProcessTable(engine);
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const admitted = supervisor.admitLane();
  const channel = new MessageChannel();
  const caller = { pid: 70, uid: 0, gid: 0, umask: 0o022 };
  dispatcher.attachLane(admitted.view, channel.port1, { caller });
  const lane = new VfsGuestClient({
    laneId: admitted.view.laneId,
    sab: admitted.view.sab,
    doorbellPort: channel.port2,
    ownerEpoch: supervisor.ownerEpoch,
    caller,
  });
  cleanups.push(async () => {
    await dispatcher.close();
    lane.close();
    supervisor.terminateOwner("test cleanup");
    await driver.release();
  });
  return { payload, lane };
}

test("nonblocking file I/O never waits on advisory locks another process holds", async () => {
  const { filesystem, client } = await pageFixture();
  holdAllLocks(client());
  const fs = client();
  const host = atomicHost(fs);
  cleanups.push(() => host.wasi.descriptors.dispose());
  const { error, fd } = host.open("file", 0, FDFLAG_NONBLOCK);
  expect(error).toBe(0);
  // Advisory locks never make read, write or append fail with EAGAIN or park the caller.
  host.iovecs([new Uint8Array(4).fill(9)]);
  expect(host.calls.fd_pread!(fd, 0, 1, 0n, 1024)).toBe(0);
  expect(host.view().getUint32(1024, true)).toBe(4);
  expect(Array.from(new Uint8Array(host.memory.buffer, 2048, 4))).toEqual([65, 66, 67, 68]);
  host.iovecs([encode("Z")]);
  expect(host.calls.fd_pwrite!(fd, 0, 1, 0n, 1024)).toBe(0);
  const appender = host.open("file", 0, FDFLAG_APPEND | FDFLAG_NONBLOCK);
  expect(appender.error).toBe(0);
  host.iovecs([encode("E")]);
  expect(host.calls.fd_write!(appender.fd, 0, 1, 1024)).toBe(0);
  expect(host.tell(appender.fd)).toBe(5);
  // A positioned write past EOF grows the file by exactly what it wrote.
  host.iovecs([encode("Y")]);
  expect(host.calls.fd_pwrite!(fd, 0, 1, 8192n, 1024)).toBe(0);
  const bytes = (await filesystem.readFile("/file"))!;
  expect(bytes.length).toBe(8193);
  expect(decode(bytes.subarray(0, 5))).toBe("ZBCDE");
  expect(bytes.subarray(5, 8192).every((byte) => byte === 0)).toBe(true);
  expect(bytes[8192]).toBe(89);
  expect(host.errors).toEqual([]);
});

test("poll_oneoff reports a regular file readable and writable at once with its remaining bytes", async () => {
  const { client } = await pageFixture();
  holdAllLocks(client());
  const host = atomicHost(client());
  cleanups.push(() => host.wasi.descriptors.dispose());
  const { fd } = host.open("file", 0, FDFLAG_NONBLOCK);
  host.iovecs([new Uint8Array(1)]);
  expect(host.calls.fd_read!(fd, 0, 1, 1024)).toBe(0);
  const view = host.view();
  const subscriptions = 4096;
  const events = 8192;
  for (const [index, type] of [EVENTTYPE_FD_READ, EVENTTYPE_FD_WRITE].entries()) {
    const at = subscriptions + index * 48;
    view.setBigUint64(at, BigInt(70 + index), true);
    view.setUint8(at + 8, type);
    view.setUint32(at + 16, fd, true);
  }
  expect(host.calls.poll_oneoff!(subscriptions, events, 2, 1024)).toBe(0);
  expect(host.view().getUint32(1024, true)).toBe(2);
  const event = (index: number) => {
    const at = events + index * 32;
    const out = host.view();
    return {
      userdata: out.getBigUint64(at, true),
      error: out.getUint16(at + 8, true),
      type: out.getUint8(at + 10),
      nbytes: out.getBigUint64(at + 16, true),
    };
  };
  expect([event(0), event(1)]).toEqual([
    { userdata: 70n, error: 0, type: EVENTTYPE_FD_READ, nbytes: 3n },
    { userdata: 71n, error: 0, type: EVENTTYPE_FD_WRITE, nbytes: 0n },
  ]);
});

test("cold persistent file I/O keeps its inode across unlink and pathname reuse", async () => {
  const { payload, lane } = await coldVolume();
  const fd = await lane.open("/file", { access: "readwrite" });
  await lane.unlink("/file");
  const replacement = await lane.open("/file", { access: "write", create: true, exclusive: true });
  await lane.write(replacement, new Uint8Array([90]));
  await lane.closeFd(replacement);
  expect((await lane.stat("/file")).ino).not.toBe((await lane.fstat(fd)).ino);
  // The open description still reads the orphaned cold inode, block for block.
  const middle = new Uint8Array(8);
  expect(await lane.read(fd, middle, 1024n * 1024n)).toBe(8);
  expect(middle).toEqual(payload.subarray(1024 * 1024, 1024 * 1024 + 8));
  expect(await lane.write(fd, new Uint8Array([89]), 0n)).toBe(1);
  const head = new Uint8Array(2);
  expect(await lane.read(fd, head, 0n)).toBe(2);
  expect(Array.from(head)).toEqual([89, payload[1]!]);
  const current = await lane.open("/file", { access: "read" });
  const now = new Uint8Array(4);
  expect(await lane.read(current, now, 0n)).toBe(1);
  expect(now[0]).toBe(90);
});

test("persistent storage read errors reach the syscall as EIO instead of parking the reader", async () => {
  const failReads = { active: false };
  const { payload, lane } = await coldVolume(failReads);
  const fd = await lane.open("/file", { access: "read" });
  failReads.active = true;
  const bytes = new Uint8Array(4096);
  expect(await errnoOf(lane.read(fd, bytes, 4096n))).toBe(Errno.EIO);
  // The failure is not sticky: once storage recovers the same read succeeds.
  failReads.active = false;
  expect(await lane.read(fd, bytes, 4096n)).toBe(4096);
  expect(bytes).toEqual(payload.subarray(4096, 8192));
});

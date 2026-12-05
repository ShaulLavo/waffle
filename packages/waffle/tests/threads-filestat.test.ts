import { expect, test } from "bun:test";
import { admitProcessObservation } from "../proc/observation.ts";
import { outcomeWord, readOutcome, serializeOutcome } from "../proc/outcome.ts";
import { RIGHTS_ALL } from "../core/rights.ts";
import { compileThreadGuest } from "../thread/guest-module.ts";
import { THREAD_LANE_BYTES } from "../thread/lane.ts";
import type { GuestFixtureEvent, GuestFixtureRequest } from "./threads-guest-worker.ts";
import { call, guestModule, i32, store } from "./threads-guest-module.ts";
import { fixtureLaneOwner, serviceFixture } from "./threads-service-fixture.ts";

// Waffle's libc profile on the supervised thread route: the extended filestat a thread writes
// matches the inode the kernel keeps, a stream reports none, and umask reaches the process mask.
const imports = [
  { name: "fd_filestat_get", params: [0x7f, 0x7f] },
  { module: "runtime_fs", name: "fd_filestat_get_ext", params: [0x7f, 0x7f] },
  { module: "runtime_fs", name: "umask", params: [0x7f, 0x7f] },
  {
    module: "runtime_fs",
    name: "path_open_mode",
    params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7f, 0x7f, 0x7f],
  },
  { module: "runtime_fs", name: "path_create_directory_mode", params: [0x7f, 0x7f, 0x7f, 0x7f] },
  { module: "runtime_fs", name: "path_filestat_get_ext", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f] },
  { module: "runtime_fs", name: "fd_filestat_set_mode", params: [0x7f, 0x7f] },
  {
    module: "runtime_fs",
    name: "path_filestat_set_mode",
    params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f],
  },
];
const FD_FILESTAT_GET = 0;
const FD_FILESTAT_GET_EXT = 1;
const UMASK = 2;
const ERRNO = 64;
const RECORD = 1024;

test("a thread's extended filestat and umask reach the kernel's inode and process state", async () => {
  const fixture = await serviceFixture();
  const root = fixture.client.preopen("/");
  const directory = fixture.descriptors.open(
    { kind: "directory", handle: root },
    RIGHTS_ALL,
    RIGHTS_ALL,
  );
  const channel = new MessageChannel();
  const reply = new SharedArrayBuffer(THREAD_LANE_BYTES);
  const thread = { directory: "test", pid: 1, tid: 1 };
  const outcome = outcomeWord();
  const worker = new Worker(new URL("./threads-guest-worker.ts", import.meta.url).href);
  const idle = Promise.withResolvers<void>();
  const failures: unknown[] = [];
  const owner = fixtureLaneOwner(fixture, {
    thread,
    port: channel.port1,
    reply,
    outcome,
    idle,
    failures,
  });
  const deadline = setTimeout(() => idle.reject(new Error("filestat guest did not idle")), 5000);
  worker.onmessage = ({ data }: MessageEvent<GuestFixtureEvent>) => {
    if (data.kind === "ready") worker.postMessage({ kind: "enter" });
    if (data.kind === "host-idle") idle.resolve();
  };
  worker.onerror = (error) => idle.reject(new Error(error.message));
  // Record i lives at RECORD + 128 * i; its call's errno at ERRNO + 4 * i.
  const calls: [number, number][] = [
    [FD_FILESTAT_GET_EXT, fixture.fd],
    [FD_FILESTAT_GET_EXT, directory],
    [FD_FILESTAT_GET_EXT, fixture.writerFd],
    [FD_FILESTAT_GET, fixture.fd],
  ];
  const body = calls
    .flatMap(([index, fd], slot) =>
      store(ERRNO + 4 * slot, i32(fd).concat(i32(RECORD + 128 * slot), call(index))),
    )
    .concat(
      store(ERRNO + 16, i32(0o027).concat(i32(ERRNO + 24), call(UMASK))),
      store(ERRNO + 20, i32(0o022).concat(i32(ERRNO + 28), call(UMASK))),
    );
  try {
    const bytes = new Uint8Array(fixture.memory.buffer);
    bytes.fill(0xff, RECORD, RECORD + 128 * calls.length);
    const module = await compileThreadGuest(guestModule({ imports, initial: body }));
    const request: GuestFixtureRequest = {
      thread,
      module,
      memory: fixture.memory,
      entry: { kind: "initial" },
      observation: admitProcessObservation(1, outcome),
      outcome: serializeOutcome(outcome),
      signal: new SharedArrayBuffer(4),
      waits: new SharedArrayBuffer(12),
      lane: { port: channel.port2, reply },
      args: [],
      env: {},
      poison: true,
    };
    worker.postMessage(request, [channel.port2]);
    await idle.promise;
    expect(failures).toEqual([]);
    expect(readOutcome(outcome)).toMatchObject({ kind: "exited", code: 0 });
    const view = new DataView(fixture.memory.buffer);
    expect(Array.from({ length: 6 }, (_, slot) => view.getUint32(ERRNO + 4 * slot, true))).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
    const record = (slot: number) => {
      const at = RECORD + 128 * slot;
      return {
        filetype: view.getUint8(at + 16),
        padding: Array.from(bytes.subarray(at + 17, at + 24)),
        nlink: view.getBigUint64(at + 24, true),
        size: view.getBigUint64(at + 32, true),
        flags: view.getUint32(at + 64, true),
        mode: view.getUint32(at + 68, true),
        uid: view.getUint32(at + 72, true),
        gid: view.getUint32(at + 76, true),
      };
    };
    const file = fixture.client.stat(fixture.resource.handle);
    const padding = [0, 0, 0, 0, 0, 0, 0];
    expect(record(0)).toEqual({
      filetype: 4,
      padding,
      nlink: BigInt(file.nlink),
      size: BigInt(file.size),
      flags: 3,
      mode: file.mode!,
      uid: file.uid!,
      gid: file.gid!,
    });
    const preopen = fixture.client.stat(root);
    expect(record(1)).toMatchObject({
      filetype: 3,
      padding,
      flags: 3,
      mode: preopen.mode!,
      uid: preopen.uid!,
      gid: preopen.gid!,
    });
    // A pipe has no inode: Preview 1's unknown filetype, one link, no mode and no owner.
    expect(record(2)).toEqual({
      filetype: 0,
      padding,
      nlink: 1n,
      size: 0n,
      flags: 0,
      mode: 0,
      uid: 0,
      gid: 0,
    });
    // The Preview 1 record is the extended record's first 64 bytes; the rest is untouched.
    expect(bytes.subarray(RECORD + 384, RECORD + 448)).toEqual(bytes.subarray(RECORD, RECORD + 64));
    expect(Array.from(bytes.subarray(RECORD + 448, RECORD + 464))).toEqual(Array(16).fill(0xff));
    // The first exchange returns the mask the process started with; the second, the thread's.
    expect(view.getUint32(ERRNO + 28, true)).toBe(0o027);
    expect(await fixture.client.client.umask(0o022)).toBe(0o022);
  } finally {
    clearTimeout(deadline);
    await owner.retire();
    worker.terminate();
    channel.port2.close();
    await fixture.dispose();
  }
});

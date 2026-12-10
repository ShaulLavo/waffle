import { expect, test } from "bun:test";
import { createNullDevice } from "../core/devices.js";
import {
  describeResource,
  descriptorKernelFd,
  DescriptorTable,
  type Stream,
} from "../core/descriptors.js";
import { FilesystemError, type DescriptorControl } from "../core/filesystem.js";
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHTS_ALL,
} from "../core/rights.js";
import { ENFILE } from "../core/control/errno.js";
import { SlotKind } from "../core/slot-kind.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { exportExactSpawnBindings } from "../proc/owner/exact-bindings.js";
import { LaneKernel } from "../proc/owner/kernel-lane.js";
import { PipeController, PipeErrno } from "../proc/pipes.js";
import { inheritSpawnDescriptors } from "../proc/supervisor/helpers.js";
import { TtyEndpoint, type TtyEndpointTransport } from "../proc/tty/endpoint.js";
import { allocateTtyTable, TtyRole, TtyTableView } from "../proc/tty/table.js";
import type { WorkerDescriptorCodec } from "../proc/worker-client.js";
import { describeSlot } from "../vfs/transport/slot-description.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";

// Pipe EOF and EPIPE must follow the last close of an end, whichever table and whichever close
// path (close, dup2, the exec sweep, spawn inheritance, exit) drops it, even when the end is
// backed by a kernel slot. The kernel's closefrom over pipe slots is in endpoint-grants.test.ts.

const PARENT = 10;
const CHILD = 11;
const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;

const statModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
]);

function withLane(run: (lane: KernelLane) => void): void {
  const lane = createKernelLane(connectTestVfsIdentity(createTestVfsIdentity()), statModule);
  try {
    run(lane);
  } finally {
    lane.dispose();
  }
}

function writerRights() {
  return { rightsBase: PIPE_WRITE_RIGHTS, rightsInheriting: 0n };
}

interface TablePipe {
  readonly readFd: number;
  readonly writeFd: number;
  /** A reader and a writer held outside the table, to observe EOF and EPIPE. */
  readonly reader: ReturnType<PipeController["retain"]>;
  readonly writer: ReturnType<PipeController["retain"]>;
}

/** A pipe whose ends sit in `lane`'s table, plus an outside reader and writer. */
function tablePipe(lane: KernelLane, cloexec = false): TablePipe {
  const pipe = new PipeController({ capacity: 64 });
  const reader = pipe.retain(PARENT, "read");
  const writer = pipe.retain(PARENT, "write");
  const [readFd, writeFd] = lane.wasi.descriptors.addPipe(
    describeResource(pipe.retain(PARENT, "read")),
    describeResource(pipe.retain(PARENT, "write")),
    { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS, cloexec },
  );
  return { readFd, writeFd, reader, writer };
}

function kernelFdOf(lane: KernelLane, fd: number): number {
  return descriptorKernelFd(lane.wasi.descriptors.get(fd)!)!;
}

/** Whether the table's last writer is gone: an empty pipe with no other writer reads as EOF. */
function readsEof(pipe: TablePipe): boolean {
  pipe.writer.close();
  return pipe.reader.tryRead([new Uint8Array(4)]) === 0;
}

/** Count the calls a kernel control receives through `name`. */
function countCalls(control: DescriptorControl, name: keyof DescriptorControl): () => number {
  let calls = 0;
  const original = control[name] as (...args: unknown[]) => unknown;
  Object.assign(control, {
    [name]: (...args: unknown[]) => {
      calls++;
      return Reflect.apply(original, control, args);
    },
  });
  return () => calls;
}

test("a spawned child that inherits a slot-backed pipe end releases it on its own close", () => {
  withLane((lane) => {
    const pipe = new PipeController({ capacity: 64 });
    const reader = pipe.retain(PARENT, "read");
    const parentWriter = lane.wasi.descriptors.add(
      describeResource(pipe.retain(PARENT, "write")),
      writerRights(),
    );
    const child = new DescriptorTable();
    inheritSpawnDescriptors(
      CHILD,
      [{ parent: parentWriter, child: 1 }],
      lane.wasi.descriptors,
      child,
      new Set(),
    );
    lane.wasi.descriptors.close(parentWriter);
    expect(reader.tryRead([new Uint8Array(4)])).toBe(-PipeErrno.AGAIN);
    child.close(1);
    expect(reader.tryRead([new Uint8Array(4)])).toBe(0);
  });
});

test("exact spawn export sends a dup'd slot-backed pipe end as one resource", () => {
  withLane((lane) => {
    const pipe = new PipeController({ capacity: 64 });
    const writer = lane.wasi.descriptors.add(
      describeResource(pipe.retain(PARENT, "write")),
      writerRights(),
    );
    const dup = lane.wasi.descriptors.dup(writer);
    let exported = 0;
    const codec = {
      export: () => ({ exported: ++exported }),
      import: () => {
        throw new Error("the export path never imports");
      },
    } as unknown as WorkerDescriptorCodec;
    const { bindings } = exportExactSpawnBindings(lane.wasi.descriptors, undefined, codec, CHILD);
    const references = bindings
      .filter((binding) => binding.fd === writer || binding.fd === dup)
      .map((binding) => binding.reference);
    expect(references).toHaveLength(2);
    expect(references[0]).toBe(references[1]!);
  });
});

test("pipe() installs both ends in one kernel call, as ends of one kernel pipe", () => {
  withLane((lane) => {
    const control = lane.fs.descriptorControl!;
    const pipes = countCalls(control, "installPipe");
    const endpoints = countCalls(control, "installEndpoint");
    const pipe = tablePipe(lane);
    expect(pipes()).toBe(1);
    expect(endpoints()).toBe(0);
    const read = describeSlot(lane.fs.client, kernelFdOf(lane, pipe.readFd));
    const write = describeSlot(lane.fs.client, kernelFdOf(lane, pipe.writeFd));
    expect(read.kind).toBe(SlotKind.PIPE);
    expect(write.endpointId).toBe(read.endpointId + 1);
    expect(read.grant).toEqual({ base: PIPE_READ_RIGHTS, inheriting: 0n });
    expect(write.grant).toEqual({ base: PIPE_WRITE_RIGHTS, inheriting: 0n });
  });
});

test("closing a slot-backed pipe end gives its peer EOF or EPIPE and clears its slot", () => {
  withLane((lane) => {
    const pipe = tablePipe(lane);
    const writeSlot = kernelFdOf(lane, pipe.writeFd);
    expect(lane.wasi.descriptors.close(pipe.writeFd)).toBe(true);
    expect(lane.fs.client.readSlot(writeSlot)).toBeUndefined();
    expect(readsEof(pipe)).toBe(true);
    const other = tablePipe(lane);
    lane.wasi.descriptors.close(other.readFd);
    other.reader.close();
    expect(other.writer.tryWrite([new Uint8Array(1)])).toBe(-PipeErrno.PIPE);
  });
});

test("dup2 onto a slot-backed pipe end closes that end", () => {
  withLane((lane) => {
    const pipe = tablePipe(lane);
    const writeSlot = kernelFdOf(lane, pipe.writeFd);
    const devNull = lane.wasi.descriptors.open(createNullDevice(), RIGHT_FD_READ, 0n);
    expect(lane.wasi.descriptors.dupTo(devNull, pipe.writeFd, false)).toBe(pipe.writeFd);
    expect(lane.wasi.descriptors.get(pipe.writeFd)!.resource.kind).not.toBe("pipe");
    // Kernel DUP2 replaces the slot in place: it now holds the device.
    const slot = describeSlot(lane.fs.client, kernelFdOf(lane, pipe.writeFd));
    expect([slot.fd, slot.kind]).toEqual([writeSlot, SlotKind.DEVICE]);
    expect(readsEof(pipe)).toBe(true);
  });
});

test("the exec sweep closes close-on-exec pipe ends in one kernel call", () => {
  withLane((lane) => {
    const kept: number[] = [];
    lane.wasi.descriptors.forEach((_entry, fd) => kept.push(fd));
    const pipe = tablePipe(lane, true);
    const slots = [kernelFdOf(lane, pipe.readFd), kernelFdOf(lane, pipe.writeFd)];
    expect(lane.wasi.descriptors.snapshotAll().filter((entry) => entry.cloexec)).toHaveLength(2);
    const control = lane.fs.descriptorControl!;
    const batches = countCalls(control, "releaseHandles");
    const singles = countCalls(control, "releaseHandle");
    lane.wasi.descriptors.closeUnlisted(kept);
    expect(batches()).toBe(1);
    expect(singles()).toBe(0);
    for (const slot of slots) expect(lane.fs.client.readSlot(slot)).toBeUndefined();
    expect(readsEof(pipe)).toBe(true);
  });
});

test("pipe() on a full kernel table installs neither end", () => {
  withLane((lane) => {
    const table = lane.wasi.descriptors;
    const opened: number[] = [];
    for (;;) {
      try {
        opened.push(table.open(createNullDevice(), RIGHT_FD_READ, 0n));
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        break;
      }
    }
    // One kernel fd free: a pipe needs two.
    table.close(opened.pop()!);
    const before = table.snapshotAll().length;
    const pipe = new PipeController({ capacity: 64 });
    const read = pipe.retain(PARENT, "read");
    const write = pipe.retain(PARENT, "write");
    expect(() =>
      table.addPipe(describeResource(read), describeResource(write), {
        readBase: PIPE_READ_RIGHTS,
        writeBase: PIPE_WRITE_RIGHTS,
      }),
    ).toThrow(RangeError);
    expect(table.snapshotAll()).toHaveLength(before);
    // The free kernel fd is still free.
    opened.push(table.open(createNullDevice(), RIGHT_FD_READ, 0n));
  });
});

test("a second binding of one description never widens the grant the first one holds", () => {
  withLane((lane) => {
    const pipe = new PipeController({ capacity: 64 });
    const description = describeResource(pipe.retain(PARENT, "read"));
    const narrow = lane.wasi.descriptors.add(description, {
      rightsBase: RIGHT_FD_READ,
      rightsInheriting: 0n,
    });
    const wide = lane.wasi.descriptors.add(description, {
      rightsBase: RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE,
      rightsInheriting: 0n,
    });
    expect(kernelFdOf(lane, wide)).not.toBe(kernelFdOf(lane, narrow));
    for (const fd of [narrow, wide]) {
      expect(lane.wasi.descriptors.get(fd)!.rightsBase).toBe(RIGHT_FD_READ);
      expect(describeSlot(lane.fs.client, kernelFdOf(lane, fd)).grant.base).toBe(RIGHT_FD_READ);
    }
  });
});

test("dispose releases every slot in one kernel call", () => {
  const lane = createKernelLane(connectTestVfsIdentity(createTestVfsIdentity()), statModule);
  const pipe = tablePipe(lane);
  const slots = [kernelFdOf(lane, pipe.readFd), kernelFdOf(lane, pipe.writeFd)];
  const control = lane.fs.descriptorControl!;
  const batches = countCalls(control, "releaseHandles");
  const singles = countCalls(control, "releaseHandle");
  const client = lane.fs.client;
  lane.wasi.descriptors.dispose();
  expect(batches()).toBe(1);
  expect(singles()).toBe(0);
  for (const slot of slots) expect(client.readSlot(slot)).toBeUndefined();
  expect(readsEof(pipe)).toBe(true);
  lane.dispose();
});

test("a fork child keeps its parent's pipe and terminal slots and leaves them to the parent", async () => {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  try {
    await sharedFs.ready();
    const identity = sharedFs.createIdentity();
    const lane = createKernelLane({ client: sharedFs.connect(identity), dispose() {} }, statModule);
    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernel = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);
    try {
      const table = lane.wasi.descriptors;
      const pipe = tablePipe(lane);
      const terminal: Stream = {
        kind: "terminal",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
        kernelEndpoint: { slotKind: SlotKind.TTY, endpointId: 31, secondary: false },
      };
      const tty = table.open(terminal, RIGHT_FD_READ | RIGHT_FD_WRITE, 0n);
      const fds = [pipe.readFd, pipe.writeFd, tty];
      const parentSlots = fds.map((fd) => kernelFdOf(lane, fd));
      const childPid = sharedFs.createIdentity().contextKey;
      const forkKey = await kernel.forkEnterChild(identity.laneId, childPid, childPid);
      table.enterForkChild();
      for (const fd of fds) expect(descriptorKernelFd(table.get(fd)!)).toBeDefined();
      expect(table.close(pipe.writeFd)).toBe(true);
      await kernel.forkExitChild(identity.laneId, forkKey, "exit");
      table.exitForkChild();
      expect(fds.map((fd) => kernelFdOf(lane, fd))).toEqual(parentSlots);
      expect(pipe.reader.tryRead([new Uint8Array(4)])).toBe(-PipeErrno.AGAIN);
      table.close(pipe.writeFd);
      expect(readsEof(pipe)).toBe(true);
    } finally {
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      lane.dispose();
      await sharedFs.reapProcess(identity);
    }
  } finally {
    await sharedFs.dispose();
  }
});

test("pipe() on a kernel out of pipe ids fails with ENFILE and installs neither end", () => {
  withLane((lane) => {
    const table = lane.wasi.descriptors;
    const before = table.snapshotAll().length;
    lane.fs.descriptorControl!.installPipe = () => -ENFILE;
    const pipe = new PipeController({ capacity: 64 });
    let failure: unknown;
    try {
      table.addPipe(
        describeResource(pipe.retain(PARENT, "read")),
        describeResource(pipe.retain(PARENT, "write")),
        { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(FilesystemError);
    expect((failure as FilesystemError).errno).toBe(ENFILE);
    expect(table.snapshotAll()).toHaveLength(before);
  });
});

test("a terminal endpoint binds a TTY slot bounded by the stream ceiling, released on close", () => {
  withLane((lane) => {
    const transport: TtyEndpointTransport = {
      table: new TtyTableView(allocateTtyTable()),
      read: () => ({ result: 0, payload: new Uint8Array(0) }),
      write: () => 0,
      ioctl: () => ({ result: 0, payload: new Uint8Array(0) }),
      close: () => {},
      wrapEndpoint: () => {
        throw new Error("no terminal is reopened");
      },
    };
    const terminal = new TtyEndpoint(0, 1, 7, TtyRole.SLAVE, transport);
    const fd = lane.wasi.descriptors.add(describeResource(terminal), {
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
    });
    const slot = kernelFdOf(lane, fd);
    const described = describeSlot(lane.fs.client, slot);
    expect(described.kind).toBe(SlotKind.TTY);
    expect(described.endpointId).toBe(7);
    // Every right but path, seek and tell; terminals pass on no rights.
    expect(described.grant).toEqual({ base: 0x18e0_41dbn, inheriting: 0n });
    lane.wasi.descriptors.close(fd);
    expect(lane.fs.client.readSlot(slot)).toBeUndefined();
  });
});

test("a relayed terminal view installs as a new slot without handing the kernel a hold", () => {
  withLane((lane) => {
    const closed: number[] = [];
    const transport: TtyEndpointTransport = {
      table: new TtyTableView(allocateTtyTable()),
      read: () => ({ result: 0, payload: new Uint8Array(0) }),
      write: () => 0,
      ioctl: () => ({ result: 0, payload: new Uint8Array(0) }),
      close: (endpointId) => closed.push(endpointId),
      wrapEndpoint: () => {
        throw new Error("no terminal is reopened");
      },
    };
    const control = lane.fs.descriptorControl!;
    const install = control.installEndpoint;
    const handed: boolean[] = [];
    control.installEndpoint = (endpoint, ...rest) => {
      handed.push(endpoint.hold !== undefined);
      return install(endpoint, ...rest);
    };
    const view = new TtyEndpoint(0, 1, 7, TtyRole.SLAVE, transport).relayedView();
    const fd = lane.wasi.descriptors.add(describeResource(view), {
      rightsBase: RIGHTS_ALL,
      rightsInheriting: RIGHTS_ALL,
    });
    expect(handed).toEqual([false]);
    lane.wasi.descriptors.close(fd);
    // Another lane holds the endpoint: this view's close releases nothing.
    expect(closed).toEqual([]);
  });
});

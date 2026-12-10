import { expect, test } from "bun:test";
import { createNullDevice } from "../core/devices.js";
import {
  DeviceEndpoint,
  describeResource,
  descriptorKernelFd,
  DescriptorTable,
  type Stream,
} from "../core/descriptors.js";
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_POLL_FD_READWRITE } from "../core/rights.js";
import { PipeController } from "../proc/pipes.js";
import { deviceEndpointId, runtimeTerminalUnit } from "../core/slot-kind.js";
import { SyntheticFile, syntheticFileCode } from "../core/synthetic-files.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { KernelProcessTable, SlotAccess, SlotKind } from "../vfs/kernel/index.js";
import { VfsEngine } from "../vfs/engine.js";
import { createSiblingVfsIdentity, type VfsConnection } from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { describeSlot, narrowSlotGrant } from "../vfs/transport/slot-description.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  createKernelLane,
  type KernelLane,
  type KernelLaneOptions,
} from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";

// Every stream a kernel-attached descriptor table binds gets a kernel slot carrying its exact
// WASI grant: pipe ends, terminal endpoints, devices and the default host stdio.

const WASI_ENOTCAPABLE = 76;
const FILESTAT_OUT = 256;
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE;
const PID = 4242;

const statModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
]);

type Lane = KernelLane;

function createLane(
  connection: { readonly client: VfsConnection; dispose(): void },
  options?: KernelLaneOptions,
): Lane {
  return createKernelLane(connection, statModule, options);
}

function withSiblingLanes(run: (a: Lane, b: Lane) => void): void {
  const identity = createTestVfsIdentity();
  const a = createLane(connectTestVfsIdentity(identity));
  let b: Lane | undefined;
  try {
    b = createLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), { sibling: true });
    run(a, b);
  } finally {
    try {
      b?.dispose();
    } finally {
      a.dispose();
    }
  }
}

function kernelFdOf(lane: Lane, fd: number): number {
  const kernelFd = descriptorKernelFd(lane.wasi.descriptors.get(fd)!);
  if (kernelFd === undefined) throw new Error(`descriptor ${fd} has no kernel slot`);
  return kernelFd;
}

test("default stdio, pipe ends and devices get kernel slots with their exact grants", () => {
  withSiblingLanes((a, b) => {
    for (const fd of [0, 1, 2]) {
      const slot = describeSlot(b.fs.client, kernelFdOf(a, fd));
      expect(slot.kind).toBe(SlotKind.DEVICE);
      expect(slot.endpointId).toBe(DeviceEndpoint.HOST_STREAM);
      // Host callbacks stay in the realm that made them: another lane must relay to them.
      expect(slot.relay).toBe(true);
      const entry = a.wasi.descriptors.get(fd)!;
      expect(slot.grant).toEqual({ base: entry.rightsBase, inheriting: entry.rightsInheriting });
    }

    const pipe = new PipeController({ capacity: 64 });
    const reader = a.wasi.descriptors.add(describeResource(pipe.retain(PID, "read")), {
      rightsBase: PIPE_READ_RIGHTS,
      rightsInheriting: 0n,
    });
    const writer = a.wasi.descriptors.add(describeResource(pipe.retain(PID, "write")), {
      rightsBase: RIGHT_POLL_FD_READWRITE,
      rightsInheriting: 0n,
      cloexec: true,
    });
    const readSlot = describeSlot(b.fs.client, kernelFdOf(a, reader));
    const writeSlot = describeSlot(b.fs.client, kernelFdOf(a, writer));
    expect(readSlot.kind).toBe(SlotKind.PIPE);
    expect(readSlot.grant).toEqual({ base: PIPE_READ_RIGHTS, inheriting: 0n });
    expect(readSlot.cloexec).toBe(false);
    expect(writeSlot.kind).toBe(SlotKind.PIPE);
    expect(writeSlot.cloexec).toBe(true);
    // The kernel allocates each pipe end its own endpoint id.
    expect(readSlot.endpointId).not.toBe(0);
    expect(writeSlot.endpointId).not.toBe(readSlot.endpointId);
    expect(readSlot.access & SlotAccess.WRITE).toBe(0);
    expect(readSlot.relay).toBe(false);

    const devNull = a.wasi.descriptors.open(createNullDevice(), RIGHT_FD_READ, 0n);
    const nullSlot = describeSlot(b.fs.client, kernelFdOf(a, devNull));
    expect(nullSlot.kind).toBe(SlotKind.DEVICE);
    expect(nullSlot.endpointId).toBe(DeviceEndpoint.NULL);
    expect(nullSlot.grant).toEqual({ base: RIGHT_FD_READ, inheriting: 0n });
    expect(nullSlot.relay).toBe(false);
  });
});

test("dup shares one endpoint description; closing every fd clears every slot", () => {
  withSiblingLanes((a, b) => {
    const pipe = new PipeController({ capacity: 64 });
    const reader = a.wasi.descriptors.add(describeResource(pipe.retain(PID, "read")), {
      rightsBase: PIPE_READ_RIGHTS,
      rightsInheriting: 0n,
    });
    const dup = a.wasi.descriptors.dup(reader);
    const original = describeSlot(b.fs.client, kernelFdOf(a, reader));
    const copy = describeSlot(b.fs.client, kernelFdOf(a, dup));
    expect(copy.fd).not.toBe(original.fd);
    expect(copy.endpointId).toBe(original.endpointId);
    expect(copy.grant).toEqual(original.grant);
    const kernelFds = [original.fd, copy.fd];
    a.wasi.descriptors.close(reader);
    a.wasi.descriptors.close(dup);
    for (const kernelFd of kernelFds) expect(b.fs.client.readSlot(kernelFd)).toBeUndefined();
  });
});

test("T-I1: a pipe end's cached grant loses fd_filestat_get when a sibling keeps only read and poll", () => {
  withSiblingLanes((a, b) => {
    const pipe = new PipeController({ capacity: 64 });
    const reader = a.wasi.descriptors.add(describeResource(pipe.retain(PID, "read")), {
      rightsBase: PIPE_READ_RIGHTS,
      rightsInheriting: 0n,
    });
    expect(a.call("fd_filestat_get", reader, FILESTAT_OUT)).toBe(0);

    // Lane B narrows the slot it shares with A; poll keeps the slot's coarse stat access.
    const kernelFd = kernelFdOf(a, reader);
    const kept = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
    narrowSlotGrant(b.fs.client, kernelFd, kept, 0n, 0, { kernelRights: true });
    expect(b.fs.client.readSlot(kernelFd)!.access & SlotAccess.STAT).toBe(SlotAccess.STAT);

    expect(a.call("fd_filestat_get", reader, FILESTAT_OUT)).toBe(WASI_ENOTCAPABLE);
    expect(a.wasi.descriptors.get(reader)!.rightsBase).toBe(kept);
  });
});

test("a host stream and a terminal-less stream are bound as host devices", () => {
  withSiblingLanes((a, b) => {
    const host: Stream = {
      kind: "terminal",
      read: () => 0,
      write: (chunks) => chunks.reduce((n, chunk) => n + chunk.length, 0),
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    };
    const fd = a.wasi.descriptors.open(host, RIGHT_FD_READ, 0n);
    const slot = describeSlot(b.fs.client, kernelFdOf(a, fd));
    expect(slot.kind).toBe(SlotKind.DEVICE);
    expect(slot.endpointId).toBe(DeviceEndpoint.HOST_STREAM);
    expect(slot.relay).toBe(true);
  });
});

test("INSTALL_ENDPOINT refuses guest-chosen pipe ids, zero terminal ids, unknown devices and non-endpoint kinds", async () => {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const table = new KernelProcessTable(engine);
  const proc = table.createProcess({
    context: 77,
    caller: { contextKey: 77, uid: 0, gid: 0, umask: 0o022 },
  });
  const grant = { base: RIGHT_FD_READ, inheriting: 0n };
  const install = (kind: number, endpointId: number) =>
    proc.fds.installEndpoint({
      kind: kind as never,
      endpointId,
      secondary: false,
      cloexec: false,
      grant,
    });
  const refused = (kind: number, endpointId: number) => {
    try {
      install(kind, endpointId);
    } catch (err) {
      expect(err).toBeInstanceOf(VfsErrnoError);
      return (err as VfsErrnoError).errno;
    }
    throw new Error("install was not refused");
  };
  expect(refused(SlotKind.PIPE, 9)).toBe(Errno.EINVAL);
  expect(refused(SlotKind.TTY, 0)).toBe(Errno.EINVAL);
  expect(refused(SlotKind.DEVICE, 0)).toBe(Errno.EINVAL);
  expect(refused(SlotKind.DEVICE, 99)).toBe(Errno.EINVAL);
  // A device's unit is checked as its kind is: each kind has only the units it serves.
  expect(refused(SlotKind.DEVICE, deviceEndpointId(DeviceEndpoint.NULL, 1))).toBe(Errno.EINVAL);
  expect(refused(SlotKind.DEVICE, deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, 0))).toBe(
    Errno.EINVAL,
  );
  expect(refused(SlotKind.DEVICE, deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, 99))).toBe(
    Errno.EINVAL,
  );
  expect(refused(SlotKind.DEVICE, deviceEndpointId(DeviceEndpoint.HOST_STREAM, 200))).toBe(
    Errno.EINVAL,
  );
  expect(() =>
    proc.fds.installEndpoint({
      kind: SlotKind.DEVICE,
      endpointId: DeviceEndpoint.NULL,
      secondary: false,
      cloexec: false,
      grant,
      cursor: { id: "cursor", installer: 1 },
    }),
  ).toThrow(VfsErrnoError);
  for (const file of Object.values(SyntheticFile)) {
    const unit = syntheticFileCode(file);
    const slot = install(SlotKind.DEVICE, deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, unit));
    expect(proc.fds.describe(slot)).toMatchObject({
      endpointId: deviceEndpointId(DeviceEndpoint.SYNTHETIC_FILE, unit),
      relay: false,
    });
  }
  const terminal = install(
    SlotKind.DEVICE,
    deviceEndpointId(DeviceEndpoint.HOST_STREAM, runtimeTerminalUnit(1, false)),
  );
  expect(proc.fds.describe(terminal).relay).toBe(true);
  expect(refused(SlotKind.VFS, 1)).toBe(Errno.EINVAL);
  const tty = install(SlotKind.TTY, 31);
  expect(proc.fds.describe(tty)).toMatchObject({
    kind: SlotKind.TTY,
    endpointId: 31,
    grant,
    relay: false,
  });
  // The kernel marks host streams relay from their kind, and every duplicate reports it.
  const relayed = install(SlotKind.DEVICE, DeviceEndpoint.HOST_STREAM);
  const copy = proc.fds.dup(relayed);
  expect(proc.fds.describe(copy)).toMatchObject({ kind: SlotKind.DEVICE, relay: true });
  expect(proc.fds.describe(install(SlotKind.PIPE, 0)).relay).toBe(false);
  expect(proc.fds.describe(install(SlotKind.DEVICE, DeviceEndpoint.NULL)).relay).toBe(false);
});

test("INSTALL_ENDPOINT opens only a terminal slave through /dev/tty", async () => {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const proc = new KernelProcessTable(engine).createProcess({
    context: 78,
    caller: { contextKey: 78, uid: 0, gid: 0, umask: 0o022 },
  });
  const install = (kind: number, endpointId: number, secondary: boolean) =>
    proc.fds.installEndpoint({
      kind: kind as never,
      endpointId,
      secondary,
      viaCtty: true,
      cloexec: false,
      grant: { base: RIGHT_FD_READ, inheriting: 0n },
    });
  const refused = (kind: number, endpointId: number, secondary: boolean) => {
    try {
      install(kind, endpointId, secondary);
    } catch (err) {
      expect(err).toBeInstanceOf(VfsErrnoError);
      return (err as VfsErrnoError).errno;
    }
    throw new Error("install was not refused");
  };
  expect(refused(SlotKind.TTY, 31, false)).toBe(Errno.EINVAL);
  expect(refused(SlotKind.PIPE, 0, true)).toBe(Errno.EINVAL);
  expect(refused(SlotKind.DEVICE, DeviceEndpoint.NULL, false)).toBe(Errno.EINVAL);
  expect(proc.fds.describe(install(SlotKind.TTY, 31, true))).toMatchObject({
    kind: SlotKind.TTY,
    endpointId: 31,
    viaCtty: true,
  });
});

test("the kernel posts drop events for socket ends only, never for pipe, terminal or device slots", async () => {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const drops: number[] = [];
  try {
    await sharedFs.ready();
    const unsubscribeClosed = sharedFs
      .socketKernelBridge()
      .onSocketLastFdClosed((endpointId) => drops.push(endpointId));
    const unsubscribeRef = sharedFs
      .socketKernelBridge()
      .onSocketLastRefDrop((endpointId) => drops.push(endpointId));
    const identity = sharedFs.createIdentity();
    const lane = createLane({ client: sharedFs.connect(identity), dispose() {} });
    try {
      const pipe = new PipeController({ capacity: 64 });
      const reader = lane.wasi.descriptors.add(describeResource(pipe.retain(PID, "read")), {
        rightsBase: PIPE_READ_RIGHTS,
        rightsInheriting: 0n,
      });
      const devNull = lane.wasi.descriptors.open(createNullDevice(), RIGHT_FD_READ, 0n);
      expect(kernelFdOf(lane, reader)).toBeGreaterThanOrEqual(0);
      expect(kernelFdOf(lane, devNull)).toBeGreaterThanOrEqual(0);
      lane.wasi.descriptors.close(reader);
      lane.wasi.descriptors.close(devNull);
      // A round trip after the closes orders every drop event before the check.
      lane.fs.getcwd();
      await sharedFs.host.getProcessContext(identity.contextKey);
    } finally {
      unsubscribeClosed();
      unsubscribeRef();
      lane.dispose();
    }
    expect(drops).toEqual([]);
  } finally {
    await sharedFs.dispose();
  }
});

test("only a realm that can block on its lane may hold a kernel-attached descriptor table", () => {
  withSiblingLanes((a) => {
    const control = a.fs.descriptorControl!;
    // Bun's main thread blocks; a browser page's main thread cannot.
    expect(control.canBlock()).toBe(true);
    const table = new DescriptorTable();
    expect(() => table.attachKernelControl({ ...control, canBlock: () => false })).toThrow(
      "needs a realm that can block",
    );
    expect(table.get(0)).toBeUndefined();
    table.attachKernelControl(control);
    table.dispose();
  });
});

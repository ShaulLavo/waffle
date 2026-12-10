import { expect, test } from "bun:test";
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_FD_SEEK,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_ACCEPT,
} from "../core/rights.js";
import { DeviceEndpoint, PipeDirection, SlotKind } from "../core/slot-kind.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { ProcessFdTable } from "../vfs/kernel/index.js";
import { pipeEndpointId } from "../vfs/kernel/endpoint-resource.js";
import type { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { dispatchPhase2Op, type Phase2DispatchHost } from "../vfs/transport/kernel-ops-p2.js";
import { VfsOpcode } from "../vfs/transport/lane-layout.js";
import { closeSlots, type SlotClose } from "../vfs/transport/slot-description.js";
import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/slot-table.js";

// The kernel bounds an endpoint slot's grant by what its kind can serve, whatever the lane asks.

const PIPE_END_RIGHTS = RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE | RIGHT_FD_FDSTAT_SET_FLAGS;
const OVERREACH =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_PATH_OPEN |
  RIGHT_PATH_UNLINK_FILE |
  RIGHT_FD_SEEK |
  RIGHT_FD_TELL |
  PIPE_END_RIGHTS;

function install(
  fds: ProcessFdTable,
  kind: number,
  endpointId: number,
  secondary = false,
): ReturnType<ProcessFdTable["describe"]> {
  const fd = fds.installEndpoint({
    kind: kind as never,
    endpointId,
    secondary,
    cloexec: false,
    grant: { base: OVERREACH, inheriting: RIGHT_PATH_OPEN },
  });
  return fds.describe(fd);
}

test("a pipe end's grant keeps only its own direction's rights", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const read = install(fds, SlotKind.PIPE, 0);
  expect(read.grant).toEqual({ base: RIGHT_FD_READ | PIPE_END_RIGHTS, inheriting: 0n });
  const write = install(fds, SlotKind.PIPE, 0, true);
  expect(write.grant).toEqual({ base: RIGHT_FD_WRITE | PIPE_END_RIGHTS, inheriting: 0n });
});

test("pipe ends and terminals follow one stream policy: fd_sync and set_times stay", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const asked = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SYNC | RIGHT_FD_FILESTAT_SET_TIMES;
  const grantOf = (kind: number, endpointId: number, secondary: boolean) =>
    fds.describe(
      fds.installEndpoint({
        kind: kind as never,
        endpointId,
        secondary,
        cloexec: false,
        grant: { base: asked | RIGHT_FD_SEEK | RIGHT_PATH_OPEN, inheriting: 0n },
      }),
    ).grant.base;
  expect(grantOf(SlotKind.TTY, 7, false)).toBe(asked);
  expect(grantOf(SlotKind.PIPE, 0, false)).toBe(asked & ~RIGHT_FD_WRITE);
  expect(grantOf(SlotKind.PIPE, 0, true)).toBe(asked & ~RIGHT_FD_READ);
});

test("terminals and host streams lose path, seek and inheriting rights; devices keep seek", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const streamGrant = { base: RIGHT_FD_READ | RIGHT_FD_WRITE | PIPE_END_RIGHTS, inheriting: 0n };
  expect(install(fds, SlotKind.TTY, 7).grant).toEqual(streamGrant);
  expect(install(fds, SlotKind.DEVICE, DeviceEndpoint.HOST_STREAM).grant).toEqual(streamGrant);
  const devNull = install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  expect(devNull.grant).toEqual({
    base: OVERREACH & ~(RIGHT_PATH_OPEN | RIGHT_PATH_UNLINK_FILE),
    inheriting: 0n,
  });
});

test("a host stream keeps sock_accept, since host-relayed sockets are host streams", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const request = (kind: number, endpointId: number) =>
    fds.describe(
      fds.installEndpoint({
        kind: kind as never,
        endpointId,
        secondary: false,
        cloexec: false,
        grant: { base: RIGHT_FD_READ | RIGHT_SOCK_ACCEPT, inheriting: 0n },
      }),
    ).grant.base;
  expect(request(SlotKind.DEVICE, DeviceEndpoint.HOST_STREAM)).toBe(
    RIGHT_FD_READ | RIGHT_SOCK_ACCEPT,
  );
  expect(request(SlotKind.TTY, 7)).toBe(RIGHT_FD_READ);
  expect(request(SlotKind.DEVICE, DeviceEndpoint.NULL)).toBe(RIGHT_FD_READ);
});

test("INSTALL_PIPE installs both ends of one pipe at the two lowest free fds", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const [read, write] = fds.installPipe({
    cloexec: true,
    readBase: OVERREACH,
    writeBase: OVERREACH,
  });
  expect([read, write]).toEqual([0, 1]);
  const readSlot = fds.describe(read);
  const writeSlot = fds.describe(write);
  expect(readSlot).toMatchObject({ kind: SlotKind.PIPE, cloexec: true, relay: false });
  expect(writeSlot.endpointId).toBe(readSlot.endpointId + 1);
  expect(readSlot.endpointId % 2).toBe(0);
  expect(readSlot.grant.base).toBe(RIGHT_FD_READ | PIPE_END_RIGHTS);
  expect(writeSlot.grant.base).toBe(RIGHT_FD_WRITE | PIPE_END_RIGHTS);
  const next = fds.installPipe({ cloexec: false, readBase: 0n, writeBase: 0n });
  expect(fds.describe(next[0]).endpointId).toBe(readSlot.endpointId + 2);
  expect(pipeEndpointId(readSlot.endpointId / 2, "write")).toBe(writeSlot.endpointId);
});

test("INSTALL_PIPE installs neither end, and spends no pipe id, when only one fd is free", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const pipeIdOf = (ends: readonly [number, number]) => fds.describe(ends[0]).endpointId / 2;
  const first = fds.installPipe({ cloexec: false, readBase: 0n, writeBase: 0n });
  const firstId = pipeIdOf(first);
  for (const fd of first) fds.close(fd);
  for (let fd = 0; fd < MAX_OPEN_FDS_PER_PROCESS - 1; fd++) {
    install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  }
  let errno: number | undefined;
  try {
    fds.installPipe({ cloexec: false, readBase: RIGHT_FD_READ, writeBase: RIGHT_FD_WRITE });
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError);
    errno = (error as VfsErrnoError).errno;
  }
  expect(errno).toBe(Errno.EMFILE);
  expect(fds.listEntries()).toHaveLength(MAX_OPEN_FDS_PER_PROCESS - 1);
  // The free fd is still the lowest free one.
  expect(install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL).fd).toBe(MAX_OPEN_FDS_PER_PROCESS - 1);
  fds.close(0);
  fds.close(1);
  expect(pipeIdOf(fds.installPipe({ cloexec: false, readBase: 0n, writeBase: 0n }))).toBe(
    firstId + 1,
  );
});

test("a single pipe end refused for EMFILE spends no pipe id", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const first = install(fds, SlotKind.PIPE, 0);
  const firstId = first.endpointId / 2;
  for (let fd = 1; fd < MAX_OPEN_FDS_PER_PROCESS; fd++) {
    install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  }
  let errno: number | undefined;
  try {
    install(fds, SlotKind.PIPE, 0);
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError);
    errno = (error as VfsErrnoError).errno;
  }
  expect(errno).toBe(Errno.EMFILE);
  fds.close(first.fd);
  expect(install(fds, SlotKind.PIPE, 0, true).endpointId).toBe(
    pipeEndpointId(firstId + 1, PipeDirection.WRITE),
  );
});

test("closefrom clears both slots of a pipe and keeps the descriptors below it", async () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const kept = install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  const ends = fds.installPipe({
    cloexec: false,
    readBase: RIGHT_FD_READ,
    writeBase: RIGHT_FD_WRITE,
  });
  fds.closeFrom(ends[0]);
  await fds.reclaimed();
  expect(fds.listEntries().map((entry) => entry.fd)).toEqual([kept.fd]);
});

test("CLOSE_MANY's kernel step skips slots already closed or reused", () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const first = install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  const second = install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  fds.close(second.fd);
  const reused = install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL);
  expect(reused.fd).toBe(second.fd);
  expect(fds.closeIfCurrent(second.fd, second.slotIncarnation)).toBe(false);
  expect(fds.closeIfCurrent(first.fd, first.slotIncarnation)).toBe(true);
  expect(fds.closeIfCurrent(first.fd)).toBe(false);
  expect(fds.listEntries().map((entry) => entry.fd)).toEqual([reused.fd]);
});

function closePayload(slots: readonly SlotClose[]): Uint8Array {
  const payload = new Uint8Array(slots.length * 8);
  const view = new DataView(payload.buffer);
  slots.forEach((slot, index) => {
    view.setUint32(index * 8, slot.fd, true);
    view.setUint32(index * 8 + 4, slot.incarnation, true);
  });
  return payload;
}

test("CLOSE_MANY closes every other slot when one close fails, then reports that failure", async () => {
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
  const slots = Array.from({ length: 3 }, () => install(fds, SlotKind.DEVICE, DeviceEndpoint.NULL));
  const failing = slots[1]!.fd;
  const closeIfCurrent = fds.closeIfCurrent.bind(fds);
  fds.closeIfCurrent = (fd, incarnation) => {
    if (fd === failing) throw new VfsErrnoError(Errno.EIO, "injected close failure");
    return closeIfCurrent(fd, incarnation);
  };
  let finished = false;
  const host = {
    processTable: { requireProcess: () => ({ fds }) },
    getPayloadView: () => new Uint8Array(slots.length),
    finishOk: () => {
      finished = true;
    },
  } as unknown as Phase2DispatchHost;
  const request = {
    opcode: VfsOpcode.CLOSE_MANY,
    flags: 0,
    arg0: BigInt(slots.length),
    arg1: 0n,
    arg2: 0n,
    payload: closePayload(
      slots.map((slot) => ({ fd: slot.fd, incarnation: slot.slotIncarnation })),
    ),
  } as Parameters<typeof dispatchPhase2Op>[2];
  const failure = await dispatchPhase2Op(host, 1, request, new AbortController().signal).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(VfsErrnoError);
  expect((failure as VfsErrnoError).errno).toBe(Errno.EIO);
  expect(finished).toBe(false);
  expect(fds.listEntries().map((entry) => entry.fd)).toEqual([failing]);
});

test("closeSlots sends every request and throws the first refusal", () => {
  const counts: number[] = [];
  const errnos = [0, Errno.EBADF, Errno.EIO];
  const client = {
    invokeSync: (opcode: number, _flags: number, count: bigint) => {
      expect(opcode).toBe(VfsOpcode.CLOSE_MANY);
      counts.push(Number(count));
      return { errno: errnos[counts.length - 1]!, res: 0n, payload: new Uint8Array(0) };
    },
    releasesRan() {},
  } as unknown as VfsGuestClient;
  const slots = Array.from({ length: 5 }, (_, fd) => ({ fd, incarnation: 0 }));
  let errno: number | undefined;
  try {
    closeSlots(client, slots, 16);
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError);
    errno = (error as VfsErrnoError).errno;
  }
  expect(counts).toEqual([2, 2, 1]);
  expect(errno).toBe(Errno.EBADF);
});

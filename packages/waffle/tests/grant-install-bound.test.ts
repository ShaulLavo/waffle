import { describe, expect, test } from "bun:test";
import {
  RIGHT_FD_ALLOCATE,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_READ,
  RIGHT_FD_SYNC,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_SHUTDOWN,
} from "../core/rights.js";
import { WASI_GRANT_ALL } from "../vfs/kernel/grant.js";
import { CanonicalOfd, ProcessFdTable, openRightsForAccess } from "../vfs/kernel/ofd.js";
import type { VfsOpenFile } from "../vfs/ofd.js";
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
} from "../vfs/kernel/slot-table.js";

const READ_ONLY_FILE_RIGHTS = openRightsForAccess("read");

function vfsOfd(directory: boolean): CanonicalOfd {
  const file = { access: "read", directory } as unknown as VfsOpenFile;
  return new CanonicalOfd({ kind: "vfs", file });
}

describe("slot grants are bounded by the slot's kernel rights at install", () => {
  test("a read-only file keeps no write right even when the creator asks for every right", () => {
    const table = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
    const requested = { base: WASI_GRANT_ALL, inheriting: WASI_GRANT_ALL };
    const reserved = table.reserveSlot();
    const fd = reserved.commit(vfsOfd(false), {
      rights: READ_ONLY_FILE_RIGHTS,
      grant: requested,
    });
    const { grant } = table.describe(fd);
    expect(grant.base & RIGHT_FD_WRITE).toBe(0n);
    expect(grant.base & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
    // Size changes are refused by the description's access mode, with the kernel's POSIX errno.
    expect(grant.base & RIGHT_FD_FILESTAT_SET_SIZE).toBe(RIGHT_FD_FILESTAT_SET_SIZE);
    expect(grant.base & RIGHT_FD_ALLOCATE).toBe(RIGHT_FD_ALLOCATE);
    expect(grant.inheriting).toBe(WASI_GRANT_ALL);
  });

  test("an exact-fd install without a grant drops what its kernel rights cannot serve", () => {
    const table = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
    const narrowKernel = READ_ONLY_FILE_RIGHTS & ~(FD_RIGHT_SYNC | FD_RIGHT_POLL);
    const fd = table.installAt(5, vfsOfd(false), { rights: narrowKernel });
    const { grant } = table.describe(fd);
    expect(grant.base & (RIGHT_FD_WRITE | RIGHT_FD_SYNC | RIGHT_POLL_FD_READWRITE)).toBe(0n);
    expect(grant.base & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
  });

  test("a read-only directory keeps the write rights it passes on", () => {
    const table = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
    const fd = table.install(vfsOfd(true), { rights: READ_ONLY_FILE_RIGHTS });
    expect(table.describe(fd).grant.base).toBe(WASI_GRANT_ALL);
  });

  test("socket and pipe installs follow their own kernel masks", () => {
    const table = new ProcessFdTable(undefined, { lockOwnerPid: 1 });
    const socket = new CanonicalOfd({ kind: "socket-end", endpointId: 7, datagram: false });
    const socketFd = table.install(socket, { rights: FD_RIGHT_READ | FD_RIGHT_STAT });
    const socketGrant = table.describe(socketFd).grant;
    expect(socketGrant.base & (RIGHT_FD_WRITE | RIGHT_SOCK_SHUTDOWN)).toBe(0n);
    expect(socketGrant.base & (RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET)).toBe(
      RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET,
    );

    const pipe = new CanonicalOfd({ kind: "pipe-end", endpointId: 8, direction: "read" });
    const pipeFd = table.install(pipe, { rights: READ_ONLY_FILE_RIGHTS });
    expect(table.describe(pipeFd).grant.base & RIGHT_FD_WRITE).toBe(0n);
  });
});

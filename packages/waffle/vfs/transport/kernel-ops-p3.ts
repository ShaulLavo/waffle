import { Errno, VfsErrnoError } from "../errno.js";
import {
  CanonicalOfd,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_STAT,
} from "../kernel/index.js";
import { encodeDirectoryEntries } from "./codec.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import { OpenFlagBit, VfsOpcode } from "./lane-layout.js";

const READONLY_CAP_FILE_RIGHTS = FD_RIGHT_READ | FD_RIGHT_SEEK | FD_RIGHT_STAT | FD_RIGHT_POLL;
const MUTATING_OPEN_BITS =
  OpenFlagBit.WRITE | OpenFlagBit.CREATE | OpenFlagBit.TRUNCATE | OpenFlagBit.APPEND;
const DOT_BYTES = new Uint8Array([0x2e]);
const READDIR_HAS_MORE_BIT = 1n << 32n;

/** Dispatch Phase 3 capability-relative preopen opcodes (`OPENAT`, `READDIR_FD`, Spec §11.3). */
export async function dispatchPhase3Op(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<boolean> {
  if (req.opcode === VfsOpcode.OPENAT) {
    await handleOpenAt(host, pid, req);
    return true;
  }
  if (req.opcode === VfsOpcode.READDIR_FD) {
    await handleReaddirFd(host, pid, req);
    return true;
  }
  return false;
}

async function handleOpenAt(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const dirFd = Number(req.arg0);
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_READ);
  if (dirEntry.ofd.resource.kind !== "dir_cap") {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory capability`);
  }
  if ((req.flags & MUTATING_OPEN_BITS) !== 0) {
    throw new VfsErrnoError(Errno.EROFS, "Directory capability preopen is read-only");
  }
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & OpenFlagBit.NONBLOCK) !== 0;
  const slot = proc.fds.reserveSlot(0);
  dirEntry.ofd.pinIo();
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const file = await dirEntry.ofd.resource.root.openReadOnly(req.payload, {
      noFollow: (req.flags & OpenFlagBit.NOFOLLOW) !== 0,
      directory: (req.flags & OpenFlagBit.DIRECTORY) !== 0,
    });
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      { label: `${dirEntry.ofd.resource.preopenName}:file`, nonBlock },
    );
    // Recheck lane and process liveness AFTER awaiting openReadOnly; `slot.commit` also enforces non-exited.
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const fd = slot.commit(openedOfd, { cloexec, rights: READONLY_CAP_FILE_RIGHTS });
    committed = true;
    host.finishOk(BigInt(fd), 0);
  } catch (err) {
    slot.release();
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {});
    }
    throw err;
  } finally {
    await dirEntry.ofd.unpinIo();
  }
}

async function handleReaddirFd(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const dirFd = Number(req.arg0);
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_READ);
  if (dirEntry.ofd.resource.kind !== "dir_cap") {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory capability`);
  }
  const limit = Math.max(1, Math.min(256, Number(req.arg1) || 128));
  const afterLen = Number(req.arg2);
  if (!Number.isInteger(afterLen) || afterLen < 0 || afterLen > req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid readdir cursor length");
  }
  const pathLen = req.payload.byteLength - afterLen;
  const relPath = pathLen > 0 ? req.payload.subarray(0, pathLen) : DOT_BYTES;
  const afterName = afterLen > 0 ? req.payload.subarray(pathLen) : undefined;
  dirEntry.ofd.pinIo();
  try {
    const page = await dirEntry.ofd.resource.root.readdirPage(relPath, {
      pageEntries: limit,
      ...(afterName ? { afterName } : {}),
    });
    const dst = host.getPayloadView();
    const payloadLen = encodeDirectoryEntries(page.entries, dst);
    const written = new DataView(dst.buffer, dst.byteOffset, dst.byteLength).getUint32(0, true);
    const hasMore = written < page.entries.length || !page.done;
    const result = BigInt(written) | (hasMore ? READDIR_HAS_MORE_BIT : 0n);
    host.finishOk(result, payloadLen);
  } finally {
    await dirEntry.ofd.unpinIo();
  }
}

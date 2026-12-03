import { Errno, VfsErrnoError } from "../errno.js";
import {
  CanonicalOfd,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
} from "../kernel/index.js";
import type { OpenOptions } from "../types.js";
import { openAtDir, readdirOpenDir } from "../engine-wasi-ops.js";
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

function decodeOpenAtOptions(flags: number, mode: number): OpenOptions {
  const wantRead = (flags & OpenFlagBit.READ) !== 0;
  const wantWrite = (flags & OpenFlagBit.WRITE) !== 0;
  let access: OpenOptions["access"] = "read";
  if ((flags & OpenFlagBit.SEARCH) !== 0) access = "search";
  else if (wantRead && wantWrite) access = "readwrite";
  else if (wantWrite) access = "write";
  return {
    access,
    create: (flags & OpenFlagBit.CREATE) !== 0,
    exclusive: (flags & OpenFlagBit.EXCLUSIVE) !== 0,
    truncate: (flags & OpenFlagBit.TRUNCATE) !== 0,
    append: (flags & OpenFlagBit.APPEND) !== 0,
    noFollow: (flags & OpenFlagBit.NOFOLLOW) !== 0,
    sync: (flags & OpenFlagBit.SYNC) !== 0,
    directory: (flags & OpenFlagBit.DIRECTORY) !== 0,
    mode: mode & 0o7777,
  };
}

function openRightsFor(access: OpenOptions["access"]): bigint {
  let rights = FD_RIGHT_SEEK | FD_RIGHT_STAT | FD_RIGHT_LOCK | FD_RIGHT_SYNC | FD_RIGHT_POLL;
  if (access === "read" || access === "readwrite") rights |= FD_RIGHT_READ;
  if (access === "write" || access === "readwrite") rights |= FD_RIGHT_WRITE;
  return rights;
}

async function handleOpenAt(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const dirFd = Number(req.arg0);
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_STAT);
  if (dirEntry.ofd.resource.kind === "dir_cap") {
    await handleOpenAtDirCap(host, proc, dirEntry.ofd, req);
    return;
  }
  if (dirEntry.ofd.resource.kind !== "vfs") {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory`);
  }
  await handleOpenAtVfsDir(host, proc, dirEntry.ofd, req);
}

async function handleOpenAtDirCap(
  host: Phase2DispatchHost,
  proc: ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>,
  dirOfd: CanonicalOfd,
  req: Phase2OpRequest,
): Promise<void> {
  if (dirOfd.resource.kind !== "dir_cap") return;
  if ((req.flags & MUTATING_OPEN_BITS) !== 0) {
    throw new VfsErrnoError(Errno.EROFS, "Directory capability preopen is read-only");
  }
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & OpenFlagBit.NONBLOCK) !== 0;
  const slot = proc.fds.reserveSlot(0);
  dirOfd.pinIo();
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const file = await dirOfd.resource.root.openReadOnly(req.payload, {
      noFollow: (req.flags & OpenFlagBit.NOFOLLOW) !== 0,
      directory: (req.flags & OpenFlagBit.DIRECTORY) !== 0,
    });
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      { label: `${dirOfd.resource.preopenName}:file`, nonBlock },
    );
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
    await dirOfd.unpinIo();
  }
}

async function handleOpenAtVfsDir(
  host: Phase2DispatchHost,
  proc: ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>,
  dirOfd: CanonicalOfd,
  req: Phase2OpRequest,
): Promise<void> {
  if (dirOfd.resource.kind !== "vfs") return;
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1) || 0o644);
  const rooted = (req.flags & OpenFlagBit.ROOTED) !== 0;
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const slot = proc.fds.reserveSlot(0);
  dirOfd.pinIo();
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const dirFile = dirOfd.resource.file;
    const file = await openAtDir(host.engine, req.payload, options, {
      caller: req.caller,
      cwd: { mountId: dirFile.mountId, dirIno: dirFile.inode },
      rooted,
    });
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      { nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0 },
    );
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const fd = slot.commit(openedOfd, { cloexec, rights: openRightsFor(options.access) });
    committed = true;
    host.finishOk(BigInt(fd), 0);
  } catch (err) {
    slot.release();
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {});
    }
    throw err;
  } finally {
    await dirOfd.unpinIo();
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
    const page = await readDirectoryPageForOfd(
      host,
      dirEntry.ofd,
      relPath,
      afterName,
      limit,
      req.caller,
    );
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

async function readDirectoryPageForOfd(
  host: Phase2DispatchHost,
  ofd: CanonicalOfd,
  relPath: Uint8Array,
  afterName: Uint8Array | undefined,
  limit: number,
  caller: Phase2OpRequest["caller"],
) {
  if (ofd.resource.kind === "dir_cap") {
    return ofd.resource.root.readdirPage(relPath, {
      pageEntries: limit,
      ...(afterName ? { afterName } : {}),
    });
  }
  if (ofd.resource.kind === "vfs") {
    return readdirOpenDir(
      host.engine,
      ofd.resource.file,
      { pageEntries: limit, ...(afterName ? { afterName } : {}) },
      caller,
    );
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
}

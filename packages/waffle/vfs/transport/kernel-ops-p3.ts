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
import { openAtDir, readdirOpenDir, reopenOpenFile } from "../engine-wasi-ops.js";
import { encodeDirectoryEntries } from "./codec.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import { OpenFlagBit, VfsOpcode } from "./lane-layout.js";

const READDIR_HAS_MORE_BIT = 1n << 32n;

/** Dispatch descriptor-relative opcodes (`OPENAT`, `READDIR_FD`). */
export async function dispatchPhase3Op(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.OPENAT:
      await handleOpenAt(host, pid, req);
      return true;
    case VfsOpcode.READDIR_FD:
      await handleReaddirFd(host, pid, req);
      return true;
    default:
      return false;
  }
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

export function openRightsFor(access: OpenOptions["access"]): bigint {
  let rights = FD_RIGHT_SEEK | FD_RIGHT_STAT | FD_RIGHT_LOCK | FD_RIGHT_SYNC | FD_RIGHT_POLL;
  if (access === "read" || access === "readwrite") rights |= FD_RIGHT_READ;
  if (access === "write" || access === "readwrite") rights |= FD_RIGHT_WRITE;
  return rights;
}

function requiredEmptyPathRights(options: OpenOptions): bigint {
  let required = FD_RIGHT_STAT;
  if (options.access === "read" || options.access === "readwrite") required |= FD_RIGHT_READ;
  if (options.access === "write" || options.access === "readwrite" || options.truncate) {
    required |= FD_RIGHT_WRITE;
  }
  return required;
}

async function handleOpenAt(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const dirFd = Number(req.arg0);
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_STAT);
  const emptyPath = (req.flags & OpenFlagBit.EMPTY_PATH) !== 0;
  if (dirEntry.ofd.resource.kind !== "vfs") {
    throw new VfsErrnoError(
      emptyPath ? Errno.EBADF : Errno.ENOTDIR,
      `Descriptor ${dirFd} is not a VFS handle`,
    );
  }
  await handleOpenAtVfsDir(host, proc, dirEntry.ofd, dirEntry.rights, req, emptyPath);
}

async function openAtTargetFile(
  host: Phase2DispatchHost,
  dirOfd: CanonicalOfd,
  req: Phase2OpRequest,
  options: OpenOptions,
  emptyPath: boolean,
) {
  if (dirOfd.resource.kind !== "vfs") throw new VfsErrnoError(Errno.EBADF, "Not a VFS handle");
  const dirFile = dirOfd.resource.file;
  if (emptyPath) {
    if (req.payload.byteLength !== 0) {
      throw new VfsErrnoError(Errno.EINVAL, "O_EMPTY_PATH requires an empty path");
    }
    return reopenOpenFile(host.engine, dirFile, options, req.caller);
  }
  return openAtDir(host.engine, req.payload, options, {
    caller: req.caller,
    cwd: { mountId: dirFile.mountId, dirIno: dirFile.inode },
    rooted: (req.flags & OpenFlagBit.ROOTED) !== 0,
  });
}

async function handleOpenAtVfsDir(
  host: Phase2DispatchHost,
  proc: ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>,
  dirOfd: CanonicalOfd,
  dirRights: bigint,
  req: Phase2OpRequest,
  emptyPath: boolean,
): Promise<void> {
  if (dirOfd.resource.kind !== "vfs") return;
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1));
  if (emptyPath) {
    const required = requiredEmptyPathRights(options);
    if ((dirRights & required) !== required) {
      throw new VfsErrnoError(Errno.EACCES, "Source descriptor lacks required right for reopen");
    }
  }
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const slot = proc.fds.reserveSlot(0);
  dirOfd.pinIo();
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const file = await openAtTargetFile(host, dirOfd, req, options, emptyPath);
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      { nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0 },
    );
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const baseRights = openRightsFor(options.access);
    const rights = emptyPath ? baseRights & dirRights : baseRights;
    const fd = slot.commit(openedOfd, { cloexec, rights });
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
  // The payload is only the continuation name; `arg2` repeats its length.
  if (Number(req.arg2) !== req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid readdir cursor length");
  }
  const afterName = req.payload.byteLength > 0 ? req.payload : undefined;
  dirEntry.ofd.pinIo();
  try {
    const page = await readDirectoryPageForOfd(host, dirEntry.ofd, afterName, limit, req.caller);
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
  afterName: Uint8Array | undefined,
  limit: number,
  caller: Phase2OpRequest["caller"],
) {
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

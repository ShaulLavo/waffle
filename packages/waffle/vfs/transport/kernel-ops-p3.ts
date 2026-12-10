import { Errno, VfsErrnoError } from "../errno.js";
import { authorizeOpenGrant, type OpenGrantRequest, type SlotGrant } from "../kernel/grant.js";
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  openRightsForAccess,
} from "../kernel/index.js";
import type { OpenOptions } from "../types.js";
import { openAtDir, readdirOpenDir, reopenOpenFile } from "../engine-wasi-ops.js";
import { encodeDirectoryEntries } from "./codec.js";
import { decodeOpenOptions } from "./dispatcher-state.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import { OpenFlagBit, READDIR_HAS_MORE_BIT, VfsOpcode } from "./lane-layout.js";
import {
  encodeSlotDescription,
  takeGrantOpenPayload,
  type GrantAuthority,
} from "./slot-description.js";
import { OpenAccess } from "../../core/open-access.js";
import { OfdResourceKind, type FdSlotReservation } from "../kernel/ofd.js";
import type { VfsOpenFile } from "../ofd.js";

/** Dispatch descriptor-relative opcodes (`OPENAT`, `READDIR_FD`). */
export async function dispatchPhase3Op(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.OPENAT:
      await handleOpenAt(host, context, req, signal);
      return true;
    case VfsOpcode.READDIR_FD:
      await handleReaddirFd(host, context, req);
      return true;
    default:
      return false;
  }
}

function decodeOpenAtOptions(flags: number, mode: number): OpenOptions {
  return decodeOpenOptions(flags, mode);
}

function openRightsFor(access: OpenOptions["access"]): bigint {
  return openRightsForAccess(access, true);
}

/** Refuse a reopen whose access the source descriptor's rights do not cover. */
function requireEmptyPathRights(sourceRights: bigint, options: OpenOptions): void {
  const required = requiredEmptyPathRights(options);
  if ((sourceRights & required) !== required) {
    throw new VfsErrnoError(Errno.EACCES, "Source descriptor lacks required right for reopen");
  }
}

function requiredEmptyPathRights(options: OpenOptions): bigint {
  let required = FD_RIGHT_STAT;
  if (options.access === OpenAccess.READ || options.access === OpenAccess.READWRITE)
    required |= FD_RIGHT_READ;
  if (
    options.access === OpenAccess.WRITE ||
    options.access === OpenAccess.READWRITE ||
    options.truncate
  ) {
    required |= FD_RIGHT_WRITE;
  }
  return required;
}

type ProcessState = ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>;

/** A rights request and the slot whose grant authorizes it. */
interface AuthorizedOpenRequest {
  readonly request: OpenGrantRequest;
  readonly authority: GrantAuthority;
}

function takeGrantRequest(req: Phase2OpRequest): {
  readonly req: Phase2OpRequest;
  readonly grant?: AuthorizedOpenRequest;
} {
  if ((req.flags & OpenFlagBit.WASI_GRANT) === 0) return { req };
  const { grant, path } = takeGrantOpenPayload(req.payload);
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1));
  return {
    req: { ...req, payload: path },
    grant: {
      request: {
        base: grant.base,
        inheriting: grant.inheriting,
        create: options.create === true,
        truncate: options.truncate === true,
      },
      authority: grant.authority,
    },
  };
}

/**
 * Authorize `grant` against its authority slot now and return the check the commit repeats: the
 * commit is the open's linearization point, and the slot must still be the one checked here.
 */
function openAuthorizer(proc: ProcessState, grant: AuthorizedOpenRequest): () => SlotGrant {
  const { authority, request } = grant;
  if (authority.fd < 0) {
    throw new VfsErrnoError(Errno.ENOTCAPABLE, "No directory grant authorizes this open");
  }
  const entry = proc.fds.get(authority.fd);
  if (!entry || (authority.incarnation !== 0 && entry.slotIncarnation !== authority.incarnation)) {
    throw new VfsErrnoError(Errno.EBADF, `Directory descriptor ${authority.fd} is not open`);
  }
  authorizeOpenGrant(entry.grant, request);
  const incarnation = entry.slotIncarnation;
  return () => authorizeOpenGrant(directoryGrantAtCommit(proc, authority.fd, incarnation), request);
}

async function handleOpenAt(
  host: Phase2DispatchHost,
  context: number,
  request: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(context);
  const { req, grant } = takeGrantRequest(request);
  const dirFd = Number(req.arg0);
  const emptyPath = (req.flags & OpenFlagBit.EMPTY_PATH) !== 0;
  if (dirFd < 0) {
    if (emptyPath) {
      throw new VfsErrnoError(Errno.EBADF, "O_EMPTY_PATH requires an open descriptor");
    }
    const authorize = grant ? openAuthorizer(proc, grant) : undefined;
    await handleOpenAtCwd(host, { context, proc, req, authorize, signal });
    return;
  }
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_STAT);
  if (dirEntry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(
      emptyPath ? Errno.EBADF : Errno.ENOTDIR,
      `Descriptor ${dirFd} is not a VFS handle`,
    );
  }
  const authorize = grant ? openAuthorizer(proc, grant) : undefined;
  await handleOpenAtVfsDir(
    host,
    { context, proc, req, authorize, signal },
    { ofd: dirEntry.ofd, rights: dirEntry.rights, emptyPath },
  );
}

/** One `OPENAT` request and the opener it is for. */
interface OpenAtCall {
  readonly context: number;
  readonly proc: ProcessState;
  readonly req: Phase2OpRequest;
  /** Repeats the directory grant check at the commit; absent without a `WASI_GRANT` request. */
  readonly authorize: (() => SlotGrant) | undefined;
  /** Cancels a FIFO open parked for its partner. */
  readonly signal: AbortSignal;
}

/**
 * Open the FIFO end `file` names, commit it into `slot` and reply. The grant is checked once,
 * before the open may park: a `close(dirfd)` during the wait cannot turn a committed rendezvous
 * into `EBADF`.
 */
async function finishFifoOpen(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  options: OpenOptions,
  file: VfsOpenFile,
  slot: FdSlotReservation,
): Promise<void> {
  const fd = await commitFifoOpen(host, call, options, file, slot);
  const { req, proc } = call;
  host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0);
}

/** The FIFO open code and the kernel's FIFO table, loaded on the first FIFO open. */
async function loadFifos(host: Phase2DispatchHost) {
  const [open, table] = await Promise.all([
    import("./kernel-fifo-open.js"),
    host.processTable.fifos(),
  ]);
  return { ...open, table };
}

async function commitFifoOpen(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  options: OpenOptions,
  file: VfsOpenFile,
  slot: FdSlotReservation,
): Promise<number> {
  let grant: SlotGrant | undefined;
  let fifos: Awaited<ReturnType<typeof loadFifos>>;
  try {
    grant = call.authorize?.();
    // FIFO opens are rare: their code loads on the first one.
    fifos = await loadFifos(host);
  } catch (error) {
    await file.close({ skipPosixRelease: true }).catch(() => {});
    throw error;
  }
  const { openFifoDescription, fifoInstallOptions, table } = fifos;
  const nonBlock = (call.req.flags & OpenFlagBit.NONBLOCK) !== 0;
  const ofd = await openFifoDescription({
    table,
    file,
    options,
    context: call.context,
    nonBlock,
    signal: call.signal,
  });
  try {
    if (!host.canAdmit() || !call.proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const cloexec = (call.req.flags & OpenFlagBit.CLOEXEC) !== 0;
    return slot.commit(ofd, fifoInstallOptions(ofd, grant, cloexec));
  } catch (error) {
    await ofd.drop().catch(() => {});
    throw error;
  }
}

/**
 * A `WASI_GRANT` open replies with the new slot's grant, and a `RUNTIME` open with its incarnation,
 * which the runtime's later close of that band slot must name.
 */
function describesOpen(flags: number): boolean {
  return (flags & (OpenFlagBit.WASI_GRANT | OpenFlagBit.RUNTIME)) !== 0;
}

/** Reply with the opened slot's exact grant, so the guest binds it without a second call. */
function describeOpened(host: Phase2DispatchHost, proc: ProcessState, fd: number): number {
  return encodeSlotDescription(proc.fds.describe(fd), host.getPayloadView());
}

/** The authority slot's grant when the open commits; the slot must still be the one checked. */
function directoryGrantAtCommit(
  proc: ProcessState,
  dirFd: number,
  slotIncarnation: number,
): SlotGrant {
  const entry = proc.fds.get(dirFd);
  if (!entry || entry.slotIncarnation !== slotIncarnation) {
    throw new VfsErrnoError(Errno.EBADF, `Directory descriptor ${dirFd} closed during open`);
  }
  return entry.grant;
}

async function handleOpenAtCwd(host: Phase2DispatchHost, call: OpenAtCall): Promise<void> {
  const { context, proc, req, authorize } = call;
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1));
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const slot = reserveOpenSlot(proc, req);
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const file = await host.processTable.withCwdRef(context, (cwd) =>
      openAtDir(
        host.engine,
        req.payload,
        { ...options, fifo: true },
        {
          caller: req.caller,
          cwd,
          rooted: (req.flags & OpenFlagBit.ROOTED) !== 0,
        },
      ),
    );
    if (file.fifo) return await finishFifoOpen(host, call, options, file, slot);
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      {
        label: `vfs:${file.mountId}:${file.inode}`,
        nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0,
      },
    );
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const grant = authorize?.();
    const fd = slot.commit(openedOfd, {
      cloexec,
      rights: openRightsFor(options.access),
      ...(grant ? { grant } : {}),
    });
    committed = true;
    host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0);
  } catch (err) {
    slot.release();
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {});
    }
    throw err;
  }
}

async function openAtTargetFile(
  host: Phase2DispatchHost,
  dirOfd: CanonicalOfd,
  dirRights: bigint,
  req: Phase2OpRequest,
  options: OpenOptions,
  emptyPath: boolean,
) {
  if (dirOfd.resource.kind !== OfdResourceKind.VFS)
    throw new VfsErrnoError(Errno.EBADF, "Not a VFS handle");
  const dirFile = dirOfd.resource.file;
  if (emptyPath) {
    if (req.payload.byteLength !== 0) {
      throw new VfsErrnoError(Errno.EINVAL, "O_EMPTY_PATH requires an empty path");
    }
    // The source descriptor bounds the reopen's access, after the inode and mount have had their
    // say, so a read-only mount answers EROFS and the inode's mode EACCES, as on Linux.
    return reopenOpenFile(host.engine, dirFile, options, req.caller, () =>
      requireEmptyPathRights(dirRights, options),
    );
  }
  return openAtDir(
    host.engine,
    req.payload,
    { ...options, fifo: true },
    {
      caller: req.caller,
      cwd: { mountId: dirFile.mountId, dirIno: dirFile.inode },
      rooted: (req.flags & OpenFlagBit.ROOTED) !== 0,
    },
  );
}

/** The directory descriptor an `OPENAT` is relative to. */
interface OpenAtDirectory {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
  /** `O_EMPTY_PATH`: reopen the descriptor's own inode. */
  readonly emptyPath: boolean;
}

async function handleOpenAtVfsDir(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  directory: OpenAtDirectory,
): Promise<void> {
  const { proc, req, authorize } = call;
  const { ofd: dirOfd, rights: dirRights, emptyPath } = directory;
  if (dirOfd.resource.kind !== OfdResourceKind.VFS) return;
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1));
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const slot = reserveOpenSlot(proc, req);
  dirOfd.pinIo();
  let pinned = true;
  const unpinDirectory = async () => {
    if (!pinned) return;
    pinned = false;
    await dirOfd.unpinIo();
  };
  let openedOfd: CanonicalOfd | undefined;
  let committed = false;
  try {
    const file = await openAtTargetFile(host, dirOfd, dirRights, req, options, emptyPath);
    if (file.fifo) {
      // The name is resolved: a parked open holds the FIFO's inode, never the directory.
      await unpinDirectory();
      return await finishFifoOpen(host, call, options, file, slot);
    }
    openedOfd = new CanonicalOfd(
      { kind: "vfs", file },
      {
        label: `vfs:${file.mountId}:${file.inode}`,
        nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0,
      },
    );
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat");
    }
    const baseRights = openRightsFor(options.access);
    const rights = emptyPath ? baseRights & dirRights : baseRights;
    // The commit is the open's linearization point: the directory grant is checked again here.
    const grant = authorize?.();
    const fd = slot.commit(openedOfd, { cloexec, rights, ...(grant ? { grant } : {}) });
    committed = true;
    host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0);
  } catch (err) {
    slot.release();
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {});
    }
    throw err;
  } finally {
    await unpinDirectory();
  }
}

async function handleReaddirFd(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(context);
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
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return readdirOpenDir(
      host.engine,
      ofd.resource.file,
      { pageEntries: limit, ...(afterName ? { afterName } : {}) },
      caller,
    );
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
}

/** The slot an `OPENAT` commits into: the runtime band for `OpenFlagBit.RUNTIME`, else lowest free. */
function reserveOpenSlot(proc: ProcessState, req: Phase2OpRequest): FdSlotReservation {
  if ((req.flags & OpenFlagBit.RUNTIME) !== 0) return proc.fds.reserveRuntimeSlot();
  return proc.fds.reserveSlot(Number(req.arg2));
}

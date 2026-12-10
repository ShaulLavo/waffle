import { isDot, isDotDot, parseBytePath } from "../bytes.js";
import {
  refuseSlashedNewName,
  validateRenameTrailingSlash,
  type ResolvePolicy,
  type RetainedDirRef,
  type WasiEngineHost,
} from "../engine-helpers.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import { FD_RIGHT_STAT, type CanonicalOfd } from "../kernel/index.js";
import {
  accessAt,
  chmodDirAt,
  fchmodOpenFile,
  fsetTimesOpenFile,
  probeAt,
  readlinkAt,
  realpathAt,
  setTimesDirAt,
  statAtWithCacheability,
  truncateOpenFile,
} from "../engine-wasi-ops.js";
import { decodeTwoPaths, encodePathStat } from "./codec.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import {
  FtruncateFlagBit,
  LANE_PAYLOAD_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  ProbeFlagBit,
  RenameFlagBit,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "./lane-layout.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { OpenAccess } from "../../core/open-access.js";
import { OfdResourceKind } from "../kernel/ofd.js";

const MAX_PROBE_PATHS = 64;

/** Dispatch Phase 5 WASI directory-relative and fast-path opcodes. */
export async function dispatchWasiOp(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.PROBE:
      await handleProbe(host, context, req);
      return true;
    case VfsOpcode.REALPATH:
      await handleRealpath(host, context, req);
      return true;
    case VfsOpcode.FCHMOD:
      await handleFchmod(host, context, req);
      return true;
    case VfsOpcode.FUTIMENS:
      await handleFutimens(host, context, req);
      return true;
    case VfsOpcode.STAT_AT:
      await handleStatAt(host, context, req);
      return true;
    case VfsOpcode.MKDIR_AT:
      await handleMkdirAt(host, context, req);
      return true;
    case VfsOpcode.MKFIFO_AT:
      await handleMkfifoAt(host, context, req);
      return true;
    case VfsOpcode.UNLINK_AT:
      await handleUnlinkAt(host, context, req);
      return true;
    case VfsOpcode.RMDIR_AT:
      await handleRmdirAt(host, context, req);
      return true;
    case VfsOpcode.RENAME_AT:
      await handleRenameAt(host, context, req);
      return true;
    case VfsOpcode.LINK_AT:
      await handleLinkAt(host, context, req);
      return true;
    case VfsOpcode.SYMLINK_AT:
      await handleSymlinkAt(host, context, req);
      return true;
    case VfsOpcode.READLINK_AT:
      await handleReadlinkAt(host, context, req);
      return true;
    case VfsOpcode.CHMOD_AT:
      await handleChmodAt(host, context, req);
      return true;
    case VfsOpcode.SET_TIMES_AT:
      await handleSetTimesAt(host, context, req);
      return true;
    case VfsOpcode.TRUNCATE_AT:
      await handleTruncateAt(host, context, req);
      return true;
    case VfsOpcode.ACCESS_AT:
      await handleAccessAt(host, context, req);
      return true;
    default:
      return false;
  }
}

async function withDirFd<T>(
  host: Phase2DispatchHost,
  context: number,
  dirFd: number,
  fn: (dirRef: RetainedDirRef | undefined) => Promise<T>,
): Promise<T> {
  if (dirFd < 0) {
    return host.processTable.withCwdRef(context, fn);
  }
  const proc = host.processTable.requireProcess(context);
  const entry = proc.fds.require(dirFd, FD_RIGHT_STAT);
  const ofd = entry.ofd;
  const dirRef = extractDirRef(ofd);
  ofd.pinIo();
  try {
    return await fn(dirRef);
  } finally {
    await ofd.unpinIo();
  }
}

type ParentAt = Awaited<
  ReturnType<ReturnType<Phase2DispatchHost["engine"]["wasiOpsHost"]>["openParentRoot"]>
>;

async function withOpenParentRoot<T>(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  path: Uint8Array,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
  fn: (parent: ParentAt) => Promise<T>,
): Promise<T> {
  const parent = await host.engine.wasiOpsHost().openParentRoot(path, req.caller, cwd, rooted);
  try {
    return await fn(parent);
  } finally {
    await parent.parentRoot.close();
  }
}

/**
 * Open the parent of `path` beneath directory FD `dirFd` (default `req.arg0`; ROOTED from the
 * single-path flag), run `fn` against it, and always close the parent root.
 */
function withParentAt<T>(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  path: Uint8Array,
  fn: (parent: ParentAt) => Promise<T>,
  dirFd = Number(req.arg0),
  rooted = (req.flags & StatFlagBit.ROOTED) !== 0,
): Promise<T> {
  return withDirFd(host, context, dirFd, (cwd) =>
    withOpenParentRoot(host, req, path, cwd, rooted, fn),
  );
}

/**
 * The leaf to mutate, keeping a trailing slash so the mutation's own resolution, under the same
 * serialized lock as the update, demands that it reach a directory through any final link.
 */
function mutationLeaf(parent: ParentAt): Uint8Array {
  if (!parent.trailingSlash) return parent.leaf;
  const out = new Uint8Array(parent.leaf.byteLength + 1);
  out.set(parent.leaf, 0);
  out[parent.leaf.byteLength] = 0x2f;
  return out;
}

/** The two-path form: source beneath `req.arg0`, destination beneath `req.arg1`. */
function withParentPair<T>(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  fn: (from: ParentAt, to: ParentAt) => Promise<T>,
  checkFrom?: (from: ParentAt) => Promise<void>,
): Promise<T> {
  const [fromPath, toPath] = decodeTwoPaths(req.payload);
  const rooted = (req.flags & RenameFlagBit.ROOTED) !== 0;
  const fromDirFd = Number(req.arg0);
  const toDirFd = Number(req.arg1);
  const runPair = (from: ParentAt, to: ParentAt): Promise<T> => {
    if (from.mountId !== to.mountId) {
      throw new VfsErrnoError(Errno.EXDEV, "Cross-mount");
    }
    return fn(from, to);
  };
  // `checkFrom` answers before the second name's parent opens.
  const runFrom = async (
    from: ParentAt,
    openTo: (next: (to: ParentAt) => Promise<T>) => Promise<T>,
  ): Promise<T> => {
    await checkFrom?.(from);
    return openTo((to) => runPair(from, to));
  };
  if (fromDirFd < 0 && toDirFd < 0) {
    return host.processTable.withCwdRef(context, (cwd) =>
      withOpenParentRoot(host, req, fromPath, cwd, rooted, (from) =>
        runFrom(from, (next) => withOpenParentRoot(host, req, toPath, cwd, rooted, next)),
      ),
    );
  }
  return withParentAt(
    host,
    context,
    req,
    fromPath,
    (from) =>
      runFrom(from, (next) => withParentAt(host, context, req, toPath, next, toDirFd, rooted)),
    fromDirFd,
    rooted,
  );
}

function extractDirRef(ofd: CanonicalOfd): RetainedDirRef {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return { mountId: ofd.resource.file.mountId, dirIno: ofd.resource.file.inode };
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
}

function decodeProbePaths(payload: Uint8Array): Uint8Array[] {
  if (payload.byteLength < 2) throw new VfsErrnoError(Errno.EINVAL, "Truncated probe payload");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(0, true);
  if (count > MAX_PROBE_PATHS) {
    throw new VfsErrnoError(Errno.EINVAL, `Probe path count ${count} exceeds ${MAX_PROBE_PATHS}`);
  }
  const paths: Uint8Array[] = [];
  let off = 2;
  for (let i = 0; i < count; i++) {
    if (off + 2 > payload.byteLength)
      throw new VfsErrnoError(Errno.EINVAL, "Truncated probe entry");
    const len = view.getUint16(off, true);
    off += 2;
    if (off + len > payload.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Truncated probe path");
    }
    paths.push(payload.subarray(off, off + len));
    off += len;
  }
  return paths;
}

async function handleProbe(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0);
  const rooted = (req.flags & ProbeFlagBit.ROOTED) !== 0;
  const wanted = (req.flags & ProbeFlagBit.DIRECTORY) !== 0 ? "directory" : "file";
  const hasMachineId = (req.flags & ProbeFlagBit.HAS_MACHINE_ID) !== 0;
  const paths = decodeProbePaths(req.payload);
  const epochBefore = host.currentNamespaceEpoch();
  const res = await withDirFd(host, context, dirFd, (cwd) =>
    probeAt(host.engine, paths, wanted, { caller: req.caller, cwd, rooted, hasMachineId }),
  );
  const epochAfter = host.currentNamespaceEpoch();
  const cacheable =
    res.cacheable && epochBefore === epochAfter && epochAfter !== NAMESPACE_EPOCH_DISABLED;
  const dst = host.getPayloadView();
  dst.set(res.statuses, 0);
  host.finishOk(
    BigInt(res.index),
    res.statuses.byteLength,
    cacheable ? ReplyFlagBit.CACHEABLE : 0,
    cacheable ? epochAfter : 0,
  );
}

async function handleRealpath(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0);
  const rooted = (req.flags & 1) !== 0;
  const canonical = await withDirFd(host, context, dirFd, (cwd) =>
    realpathAt(host.engine, req.payload, { caller: req.caller, cwd, rooted }),
  );
  if (canonical.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Resolved realpath exceeds lane payload");
  }
  host.getPayloadView().set(canonical, 0);
  host.finishOk(BigInt(canonical.byteLength), canonical.byteLength);
}

async function handleFchmod(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(context);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT);
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "fchmod requires a VFS file descriptor");
  }
  entry.ofd.pinIo();
  try {
    await fchmodOpenFile(
      host.engine,
      entry.ofd.resource.file,
      Number(req.arg1) & 0o7777,
      req.caller,
    );
    host.finishOk(0n, 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

async function handleFutimens(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(context);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT);
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "futimens requires a VFS file descriptor");
  }
  const hasAtime = (req.flags & 1) !== 0;
  const hasMtime = (req.flags & 2) !== 0;
  const unsigned = (req.flags & 4) !== 0;
  const decodeTime = (value: bigint) =>
    unsigned ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value);
  entry.ofd.pinIo();
  try {
    await fsetTimesOpenFile(
      host.engine,
      entry.ofd.resource.file,
      {
        ...(hasAtime ? { atimeNs: decodeTime(req.arg1) } : {}),
        ...(hasMtime ? { mtimeNs: decodeTime(req.arg2) } : {}),
      },
      req.caller,
    );
    host.finishOk(0n, 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

async function handleStatAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0);
  const follow = (req.flags & StatFlagBit.FOLLOW) !== 0;
  const rooted = (req.flags & StatFlagBit.ROOTED) !== 0;
  const epochBefore = host.currentNamespaceEpoch();
  const res = await withDirFd(host, context, dirFd, (cwd) =>
    statAtWithCacheability(host.engine, req.payload, {
      follow,
      caller: req.caller,
      cwd,
      rooted,
    }),
  );
  const epochAfter = host.currentNamespaceEpoch();
  const cacheable =
    res.cacheable && epochBefore === epochAfter && epochAfter !== NAMESPACE_EPOCH_DISABLED;
  let replyFlags = cacheable ? ReplyFlagBit.CACHEABLE : 0;
  if (res.kind === "enoent") {
    if (res.parentExists) replyFlags |= ReplyFlagBit.PARENT_EXISTS;
    host.finishError(Errno.ENOENT, replyFlags, cacheable ? epochAfter : 0);
    return;
  }
  const len = encodePathStat(res.stat, host.getPayloadView());
  host.finishOk(0n, len, replyFlags, cacheable ? epochAfter : 0);
}

async function handleMkdirAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const mode = Number(req.arg1) & 0o7777;
  await withParentAt(host, context, req, req.payload, (parent) =>
    parent.parentRoot.mkdir(parent.leaf, { mode }),
  );
  host.finishOk(0n, 0);
}

async function handleMkfifoAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const confined = (req.flags & StatFlagBit.ROOTED) === 0;
  const created = await withDirFd(host, context, Number(req.arg0), (cwd) =>
    host.engine.createFifoNode(req.payload, req.caller, cwd, confined, Number(req.arg1) & 0o7777),
  );
  host.finishOk(created.ino, 0);
}

async function handleUnlinkAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  await withParentAt(host, context, req, req.payload, async (parent) => {
    if (parent.trailingSlash) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash");
    }
    if (!(await parent.parentRoot.unlink(parent.leaf))) {
      throw new VfsErrnoError(Errno.ENOENT, "Entry does not exist");
    }
  });
  host.finishOk(0n, 0);
}

async function handleRmdirAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  await withParentAt(host, context, req, req.payload, (parent) =>
    parent.parentRoot.rmdir(parent.leaf),
  );
  host.finishOk(0n, 0);
}

async function handleRenameAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const noReplace = (req.flags & RenameFlagBit.NOREPLACE) !== 0;
  const exchange = (req.flags & RenameFlagBit.EXCHANGE) !== 0;
  await withParentPair(host, context, req, async (from, to) => {
    await validateRenameTrailingSlash(from, to);
    await to.parentRoot.renameFrom(from.parentRoot, from.leaf, to.leaf, { noReplace, exchange });
  });
  host.finishOk(0n, 0);
}

async function handleLinkAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  await withParentPair(
    host,
    context,
    req,
    async (from, to) => {
      if (to.trailingSlash) await refuseSlashedNewName(to);
      if (from.trailingSlash) await refuseDirectoryLink(to);
      await to.parentRoot.linkFrom(from.parentRoot, from.leaf, to.leaf);
    },
    lookUpLinkSource,
  );
  host.finishOk(0n, 0);
}

/**
 * As Linux's `do_linkat`, the source is looked up before the new name: a missing one is ENOENT,
 * and one ending in '/' follows a final symlink and must be a directory.
 */
async function lookUpLinkSource(from: ParentAt): Promise<void> {
  const stat = await from.parentRoot.stat(from.leaf, { follow: from.trailingSlash });
  if (from.trailingSlash && stat.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
  }
}

/**
 * A source ending in '/' named a directory, which has no hard links. As on Linux, an existing new
 * name is EEXIST before the link is refused EPERM.
 */
async function refuseDirectoryLink(to: ParentAt): Promise<never> {
  const exists = await to.parentRoot.stat(to.leaf, { follow: false }).then(
    () => true,
    (error: unknown) => {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return false;
      throw error;
    },
  );
  if (exists) throw new VfsErrnoError(Errno.EEXIST, "File exists");
  throw new VfsErrnoError(Errno.EPERM, "Hard links to directories are not allowed");
}

async function handleSymlinkAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const [target, linkPath] = decodeTwoPaths(req.payload);
  await withParentAt(host, context, req, linkPath, async (parent) => {
    if (parent.trailingSlash) await refuseSlashedNewName(parent);
    await parent.parentRoot.symlink(target, parent.leaf);
  });
  host.finishOk(0n, 0);
}

async function handleReadlinkAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0);
  const rooted = (req.flags & StatFlagBit.ROOTED) !== 0;
  const target = await withDirFd(host, context, dirFd, (cwd) =>
    readlinkAt(host.engine, req.payload, { caller: req.caller, cwd, rooted }),
  );
  if (target.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Symlink target exceeds lane payload");
  }
  host.getPayloadView().set(target, 0);
  host.finishOk(BigInt(target.byteLength), target.byteLength);
}

function isSelfOrRootPath(rawPath: Uint8Array): boolean {
  if (rawPath.byteLength === 0) return false;
  const parsed = parseBytePath(rawPath);
  if (parsed.components.length === 0) return true;
  const last = parsed.components[parsed.components.length - 1]!;
  return isDot(last) || isDotDot(last);
}

async function handleChmodAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const mode = Number(req.arg1) & 0o7777;
  if (isSelfOrRootPath(req.payload)) {
    const rooted = (req.flags & StatFlagBit.ROOTED) !== 0;
    await withDirFd(host, context, Number(req.arg0), (cwd) =>
      chmodDirAt(host.engine, req.payload, mode, req.caller, cwd, rooted),
    );
    host.finishOk(0n, 0);
    return;
  }
  await withParentAt(host, context, req, req.payload, async (parent) => {
    await parent.parentRoot.chmod(mutationLeaf(parent), mode);
  });
  host.finishOk(0n, 0);
}

async function handleSetTimesAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const follow = (req.flags & StatFlagBit.FOLLOW) !== 0;
  const hasAtime = (req.flags & (1 << 2)) !== 0;
  const hasMtime = (req.flags & (1 << 3)) !== 0;
  const unsigned = (req.flags & (1 << 4)) !== 0;
  const decodeTime = (value: bigint) =>
    unsigned ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value);
  const times = {
    ...(hasAtime ? { atimeNs: decodeTime(req.arg1) } : {}),
    ...(hasMtime ? { mtimeNs: decodeTime(req.arg2) } : {}),
  };
  if (isSelfOrRootPath(req.payload)) {
    const rooted = (req.flags & StatFlagBit.ROOTED) !== 0;
    await withDirFd(host, context, Number(req.arg0), (cwd) =>
      setTimesDirAt(host.engine, req.payload, times, req.caller, cwd, rooted),
    );
    host.finishOk(0n, 0);
    return;
  }
  await withParentAt(host, context, req, req.payload, async (parent) => {
    // A trailing slash names the directory the final link reaches, as path resolution does.
    await parent.parentRoot.setTimes(mutationLeaf(parent), times, { follow });
  });
  host.finishOk(0n, 0);
}

async function handleTruncateAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  const known = FtruncateFlagBit.GROW_ONLY | FtruncateFlagBit.ROOTED | FtruncateFlagBit.EMPTY_PATH;
  if ((req.flags & ~known) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid truncate_at flags");
  }
  const dirFd = Number(req.arg0);
  const size = req.arg1;
  const rooted = (req.flags & FtruncateFlagBit.ROOTED) !== 0;
  const growOnly = (req.flags & FtruncateFlagBit.GROW_ONLY) !== 0;
  if ((req.flags & FtruncateFlagBit.EMPTY_PATH) !== 0) {
    await truncateDescriptorInode(host, context, req, growOnly);
    return;
  }
  const file = await withDirFd(host, context, dirFd, async (cwd) => {
    const ops = host.engine.wasiOpsHost();
    await refuseNonRegularTruncate(ops, req.payload, ops.policyFor(req.caller, true, cwd, rooted));
    return ops.openUnder(
      req.payload,
      { access: OpenAccess.WRITE },
      ops.policyFor(req.caller, true, cwd, rooted),
    );
  });
  try {
    await file.truncate(size, growOnly ? { growOnly: true } : undefined);
  } finally {
    // truncate(2) opens no descriptor, so the caller's record locks stay.
    await file.close({ skipPosixRelease: true });
  }
  host.finishOk(0n, 0);
}

/** `TRUNCATE_AT` with `EMPTY_PATH`: the inode descriptor `arg0` refers to, whatever its access. */
async function truncateDescriptorInode(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  growOnly: boolean,
): Promise<void> {
  if (req.payload.byteLength !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "An empty-path truncate takes no path");
  }
  const proc = host.processTable.requireProcess(context);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT);
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated");
  }
  entry.ofd.pinIo();
  try {
    await truncateOpenFile(host.engine, entry.ofd.resource.file, req.arg1, growOnly, req.caller);
  } finally {
    await entry.ofd.unpinIo();
  }
  host.finishOk(0n, 0);
}

/**
 * As Linux's `vfs_truncate`: a target that is neither a regular file nor a directory fails
 * `EINVAL` before any permission check, and is never opened. A directory keeps open's `EISDIR`.
 */
async function refuseNonRegularTruncate(
  ops: WasiEngineHost,
  rawPath: Uint8Array,
  policy: ResolvePolicy,
): Promise<void> {
  const target = await ops.resolve(rawPath, policy);
  if (target.kind !== "existing") return;
  const kind = target.inode.kind;
  if (kind === NodeKinds.FILE || kind === NodeKinds.DIRECTORY) return;
  throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated");
}

async function handleAccessAt(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  if ((req.flags & ~(StatFlagBit.FOLLOW | StatFlagBit.ROOTED)) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access_at flags");
  }
  const dirFd = Number(req.arg0);
  const amode = Number(req.arg1);
  if (!Number.isInteger(amode) || (amode & ~7) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access mode");
  }
  const follow = (req.flags & StatFlagBit.FOLLOW) !== 0;
  const rooted = (req.flags & StatFlagBit.ROOTED) !== 0;
  const res = await withDirFd(host, context, dirFd, (cwd) =>
    accessAt(host.engine, req.payload, amode, {
      follow,
      caller: req.caller,
      cwd,
      rooted,
    }),
  );
  host.finishOk(res.isDirectory ? 1n : 0n, 0);
}

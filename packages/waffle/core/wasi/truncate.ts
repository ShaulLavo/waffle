import {
  deniesAccess,
  reopenDescriptor,
  resolveDescriptorPath,
  type DescriptorPath,
} from "../fd-reopen.js";
import { resolvePath } from "../embedder-paths.js";
import type { FileHandle } from "../filesystem.js";
import { NodeKinds } from "../node-kinds.js";
import { RIGHT_FD_FILESTAT_SET_SIZE, RIGHT_FD_WRITE } from "../rights.js";
import {
  EACCES,
  EFBIG,
  EINVAL,
  EISDIR,
  ENOENT,
  FinalLookup,
  followsFinal,
  isSupportedFileSize,
  wasiMachineId,
  wasiReadPathname,
  wasiRooted,
  type WasiState,
} from "./constants.js";
import type { PathDir } from "./paths.js";

/** The rights a reopen of a `/dev/fd/N` file needs to set its size. */
const TRUNCATE_RIGHTS = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE;

/**
 * `truncate`: set the size of the file `path` names, following a final link. As Linux's
 * `vfs_truncate`, a directory is EISDIR and any other non-regular file EINVAL, each before write
 * permission, which comes before the size. A name the filesystem does not have is looked up in
 * the descriptor namespace, as an open looks it up, so `/dev/fd/N` names descriptor N's inode and
 * `/dev/null` is a device.
 */
export function truncatePathIn(
  state: WasiState,
  target: PathDir,
  ptr: number,
  len: number,
  size: bigint,
): number {
  const name = wasiReadPathname(state, ptr, len);
  const path = resolvePath(
    state.opts.fs,
    target.handle,
    name,
    followsFinal(FinalLookup.FOLLOW, name),
    wasiRooted(state),
  );
  if (typeof path !== "number" && path.node !== undefined)
    return truncateNode(state, path.node, size);
  if (typeof path === "number" && path !== ENOENT) return path;
  const alias = resolveDescriptorPath(
    state.descriptors,
    state.opts.fs,
    target.entry,
    name,
    "follow",
    wasiRooted(state),
    wasiMachineId(state) !== undefined,
    target.handle,
  );
  if (alias === undefined) return ENOENT;
  if (typeof alias === "number") return alias;
  return truncateAlias(state, alias, size);
}

/** A regular file's size, set through `node`, a handle the lookup holds and nothing opened. */
function truncateNode(state: WasiState, node: FileHandle, size: bigint): number {
  const fs = state.opts.fs;
  const kind = fs.stat(node).kind;
  if (kind === NodeKinds.DIRECTORY) return EISDIR;
  if (kind !== NodeKinds.FILE) return EINVAL;
  if (!isSupportedFileSize(size)) return deniesAccess(fs, node, RIGHT_FD_WRITE) ? EACCES : EFBIG;
  return fs.resize(node, Number(size), true);
}

/**
 * The inode a descriptor name reaches. `/dev/fd/N` checks write permission on N's inode, not
 * N's access mode, so the file is reopened for writing, resized through the new description and
 * closed, as an open and `ftruncate` would.
 */
function truncateAlias(state: WasiState, alias: DescriptorPath, size: bigint): number {
  if ("resolved" in alias) {
    const node = alias.resolved.node;
    return node === undefined ? ENOENT : truncateNode(state, node, size);
  }
  // The synthetic `/etc` files are root's and read-only, as a write open of one finds.
  if ("syntheticFile" in alias) return EACCES;
  if (!("source" in alias)) return EINVAL;
  const source = state.descriptors.get(alias.source);
  if (!source) return ENOENT;
  const resource = source.resource;
  if (resource.kind === NodeKinds.DIRECTORY) return EISDIR;
  if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return EACCES;
  if (resource.kind !== NodeKinds.FILE) return EINVAL;
  const fs = state.opts.fs;
  if (fs.stat(resource.handle).kind !== NodeKinds.FILE) return EINVAL;
  const fd = reopenDescriptor(state.descriptors, fs, alias.source, 0, 0, TRUNCATE_RIGHTS, 0n, true);
  if (fd < 0) return -fd;
  try {
    const reopened = state.descriptors.get(fd)?.resource;
    if (reopened?.kind !== NodeKinds.FILE) return EINVAL;
    if (!isSupportedFileSize(size)) return EFBIG;
    return fs.resize(reopened.handle, Number(size), true);
  } finally {
    state.descriptors.close(fd);
  }
}

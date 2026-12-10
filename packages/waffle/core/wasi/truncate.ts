import { deniesAccess, resolveDescriptorPath, type DescriptorPath } from "../fd-reopen.js";
import { resolvePath } from "../embedder-paths.js";
import type { FileHandle } from "../filesystem.js";
import { NodeKinds } from "../node-kinds.js";
import { RIGHT_FD_WRITE } from "../rights.js";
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

/**
 * `truncate`: set the size of the file `path` names, following a final link, without opening it.
 * As Linux's `vfs_truncate`, a directory is EISDIR and any other non-regular file EINVAL, each
 * before write permission, which comes before the size. The name is looked up as an open looks it
 * up: descriptor and device names first, so `/dev/fd/N` names descriptor N's inode and
 * `/dev/null` is a device, then the filesystem.
 */
export function truncatePathIn(
  state: WasiState,
  target: PathDir,
  ptr: number,
  len: number,
  size: bigint,
): number {
  const name = wasiReadPathname(state, ptr, len);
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
  if (typeof alias === "number") return alias;
  if (alias !== undefined) return truncateAlias(state, alias, size);
  const path = resolvePath(
    state.opts.fs,
    target.handle,
    name,
    followsFinal(FinalLookup.FOLLOW, name),
    wasiRooted(state),
  );
  if (typeof path === "number") return path;
  return path.node === undefined ? ENOENT : truncateNode(state, path.node, size);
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
 * The inode a descriptor or device name reaches. `/dev/fd/N` checks write permission on N's
 * inode, not N's access mode, and opens and closes nothing, so N's record locks stay and a full
 * descriptor table does not matter.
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
  if (!isSupportedFileSize(size)) {
    return deniesAccess(fs, resource.handle, RIGHT_FD_WRITE) ? EACCES : EFBIG;
  }
  return fs.truncateInode(resource.handle, Number(size));
}

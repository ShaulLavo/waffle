// The libc profile's `runtime_fs` imports (docs/host-abi.md#libc-profile-imports). Only a guest
// linked with the profile imports them, so the bootstrap loads this module for that guest alone.
import type { FileStat } from "../filesystem.js";
import { RIGHT_FD_FILESTAT_GET } from "../rights.js";
import type { Wasi } from "../wasi.js";
import { EFAULT, ENOTSUP, SUCCESS } from "./constants.js";
import { encodeFilestat, type FilestatRecord, type FilestatWriter } from "./filestat.js";
import { pathOpen } from "./paths.js";

/** Extended filestat flag: the mode word carries the inode's permission bits. */
const FILESTAT_EXT_MODE = 1;
/** Extended filestat flag: the uid and gid words carry the inode's owner. */
const FILESTAT_EXT_OWNER = 2;

/** {@link encodeFilestat}, then a flags word, the permission bits, the owner uid and gid. */
function encodeFilestatExt(
  write: FilestatWriter,
  ptr: number,
  node: FileStat | null,
  streamType: number,
): void {
  encodeFilestat(write, ptr, node, streamType);
  const mode = node?.mode;
  const owned = node?.uid !== undefined && node.gid !== undefined;
  const flags = (mode === undefined ? 0 : FILESTAT_EXT_MODE) | (owned ? FILESTAT_EXT_OWNER : 0);
  write.u32(ptr + 64, flags);
  write.u32(ptr + 68, (mode ?? 0) & 0o7777);
  write.u32(ptr + 72, owned ? node.uid! >>> 0 : 0);
  write.u32(ptr + 76, owned ? node.gid! >>> 0 : 0);
}

/** The 80-byte extended filestat: the Preview 1 record, then four u32 words. */
const EXTENDED_FILESTAT: FilestatRecord = { bytes: 80, encode: encodeFilestatExt };

/** Serve the libc profile's imports from `wasi`. */
export function installLibcProfile(wasi: Wasi): void {
  const state = wasi.state;
  const fs = state.opts.fs;
  wasi.extendFilesystem({
    path_filestat_get_ext: (fd: number, flags: number, ptr: number, len: number, buf: number) =>
      wasi.pathFilestat(fd, flags, ptr, len, buf, EXTENDED_FILESTAT),
    fd_filestat_get_ext: wasi.descriptorCall(RIGHT_FD_FILESTAT_GET, (resource, ptr: number) =>
      wasi.fdFilestat(resource, ptr, EXTENDED_FILESTAT),
    ),
    path_open_mode: (
      fd: number,
      dirflags: number,
      ptr: number,
      len: number,
      oflags: number,
      rightsBase: bigint,
      rightsInheriting: bigint,
      fdflags: number,
      mode: number,
      fdOut: number,
    ) =>
      pathOpen(
        state,
        fd,
        dirflags,
        ptr,
        len,
        oflags,
        rightsBase,
        rightsInheriting,
        fdflags,
        fdOut,
        (mode >>> 0) & 0o7777,
      ),
    path_create_directory_mode: (fd: number, ptr: number, len: number, mode: number) =>
      wasi.createDirectory(fd, ptr, len, (mode >>> 0) & 0o7777),
    umask: (mask: number, previousOut: number) => {
      if (!fs.umask) return ENOTSUP;
      previousOut >>>= 0;
      if (previousOut + 4 > state.memory.bytes().length) return EFAULT;
      state.memory.view().setUint32(previousOut, fs.umask((mask >>> 0) & 0o777), true);
      return SUCCESS;
    },
  });
}

// The libc profile's `runtime_fs` imports (docs/host-abi.md#libc-profile-imports). Only a guest
// linked with the profile imports them, so the bootstrap loads this module for that guest alone.
import type { FileStat } from "../filesystem.js"
import type { Descriptor } from "../descriptors.js"
import { pathByteLength, writePathBytes } from "../path-bytes.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_GET,
} from "../rights.js"
import type { Wasi } from "../wasi.js"
import {
  EACCES,
  EBADF,
  EFAULT,
  EINVAL,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSUP,
  ERANGE,
  EROFS,
  SUCCESS,
  followsFinal,
  lookupFlags,
  O_CLOEXEC,
  O_NOCTTY,
  O_WRITE,
  wasiReadPathname,
  wasiRooted,
  type WasiState,
} from "./constants.js"
import {
  describesFifo,
  encodeFilestat,
  type FilestatRecord,
  type FilestatWriter,
} from "./filestat.js"
import { pathOpen, resolveSyntheticFile, withPathDir, type PathDir } from "./paths.js"
import { NodeKinds } from "../node-kinds.js"

/** Extended filestat flag: the mode word carries the inode's permission bits. */
const FILESTAT_EXT_MODE = 1
/** Extended filestat flag: the uid and gid words carry the inode's owner. */
const FILESTAT_EXT_OWNER = 2
/** Extended filestat flag: the blocks word carries the inode's 512-byte block count. */
const FILESTAT_EXT_BLOCKS = 4
/** Extended filestat flag: a FIFO inode or a pipe, which no Preview 1 filetype names. */
const FILESTAT_EXT_FIFO = 8
/** Extended filestat flag: the rdev word carries a character device's number. */
const FILESTAT_EXT_RDEV = 16

const ACCESS_X_OK = 1
const ACCESS_W_OK = 2
const ACCESS_R_OK = 4

/**
 * {@link encodeFilestat}, then flags, permission bits, owner uid/gid, 512-byte blocks, and a
 * character device's number.
 */
function encodeFilestatExt(
  write: FilestatWriter,
  ptr: number,
  node: FileStat | null,
  streamType: number,
  streamRdev?: bigint,
): void {
  encodeFilestat(write, ptr, node, streamType)
  const mode = node?.mode
  const owned = node?.uid !== undefined && node.gid !== undefined
  const blocks = node?.blocks
  const rdev = node ? node.rdev : streamRdev
  const flags =
    (mode === undefined ? 0 : FILESTAT_EXT_MODE) |
    (owned ? FILESTAT_EXT_OWNER : 0) |
    (blocks === undefined ? 0 : FILESTAT_EXT_BLOCKS) |
    (describesFifo(node, streamType) ? FILESTAT_EXT_FIFO : 0) |
    (rdev === undefined ? 0 : FILESTAT_EXT_RDEV)
  write.u32(ptr + 64, flags)
  write.u32(ptr + 68, (mode ?? 0) & 0o7777)
  write.u32(ptr + 72, owned ? node.uid! >>> 0 : 0)
  write.u32(ptr + 76, owned ? node.gid! >>> 0 : 0)
  write.u64(ptr + 80, blocks ?? 0n)
  write.u64(ptr + 88, rdev ?? 0n)
}

/** The 96-byte extended filestat: Preview 1 record, four u32 words, u64 blocks and u64 rdev. */
const EXTENDED_FILESTAT: FilestatRecord = { bytes: 96, encode: encodeFilestatExt }

/** A synthetic `/etc` file is a read-only regular file: `R_OK` and `F_OK` only. */
function syntheticFileAccessError(amode: number): number {
  if ((amode & ACCESS_W_OK) !== 0) return EROFS
  if ((amode & ACCESS_X_OK) !== 0) return EACCES
  return SUCCESS
}

function dirfdAccessRightsError(inheriting: bigint, amode: number, isDirectory: boolean): number {
  let required = 0n
  if ((amode & ACCESS_R_OK) !== 0) {
    required |= isDirectory ? RIGHT_FD_READDIR : RIGHT_FD_READ
  }
  if ((amode & ACCESS_W_OK) !== 0) {
    required |= RIGHT_FD_WRITE
  }
  return (inheriting & required) === required ? SUCCESS : EACCES
}

function pathAccess(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  amode: number,
  flags: number,
): number {
  amode >>>= 0
  flags >>>= 0
  return withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
    accessIn(state, target, ptr, len, amode, flags),
  )
}

function accessIn(
  state: WasiState,
  { entry, handle }: PathDir,
  ptr: number,
  len: number,
  amode: number,
  flags: number,
): number {
  if ((amode & ~7) !== 0 || (flags & ~1) !== 0) return EINVAL
  const access = state.opts.fs.access
  if (!access) return ENOSYS
  const name = wasiReadPathname(state, ptr, len)
  const follow = followsFinal(lookupFlags(flags), name)
  const result = access.call(state.opts.fs, handle, name, amode, follow, wasiRooted(state))
  let isDirectory = result.isDirectory === true
  if (result.errno !== SUCCESS) {
    if (result.errno !== ENOENT) return result.errno
    const file = resolveSyntheticFile(state, entry, name, follow, handle)
    if (typeof file === "number") return file
    if (file === undefined) return ENOENT
    const virtualErr = syntheticFileAccessError(amode)
    if (virtualErr !== SUCCESS) return virtualErr
    isDirectory = false
  }
  return dirfdAccessRightsError(entry.rightsInheriting, amode, isDirectory)
}

/** The root preopen whose grant authorizes a working-directory change, or `ENOTCAPABLE`. */
function cwdRootAuthority(state: WasiState): Descriptor | number {
  const root = state.descriptors.rootPreopen()
  if (!root || root.resource.kind !== NodeKinds.DIRECTORY || !wasiRooted(state)) return ENOTCAPABLE
  return (root.rightsBase & RIGHT_PATH_FILESTAT_GET) !== 0n ? root : ENOTCAPABLE
}

function cwdChdir(state: WasiState, ptr: number, len: number): number {
  const chdir = state.opts.fs.chdir
  if (!chdir) return ENOSYS
  const root = cwdRootAuthority(state)
  if (typeof root === "number") return root
  const name = wasiReadPathname(state, ptr, len)
  // The kernel checks the root's right again against its slot's current grant.
  return state.descriptors.withGrantRight(root, RIGHT_PATH_FILESTAT_GET, () =>
    chdir.call(state.opts.fs, name),
  )
}

function cwdFchdir(state: WasiState, fd: number): number {
  const fchdir = state.opts.fs.fchdir
  if (!fchdir) return ENOSYS
  const entry = state.descriptors.get(fd >>> 0)
  if (!entry) return EBADF
  const resource = entry.resource
  if (resource.kind !== NodeKinds.DIRECTORY) return ENOTDIR
  const root = cwdRootAuthority(state)
  if (typeof root === "number") return root
  return state.descriptors.withGrantRight(root, RIGHT_PATH_FILESTAT_GET, () =>
    fchdir.call(state.opts.fs, resource.handle),
  )
}

function cwdGetcwd(state: WasiState, buf: number, capacity: number, used: number): number {
  const getcwd = state.opts.fs.getcwd
  if (!getcwd) return ENOSYS
  buf >>>= 0
  capacity >>>= 0
  used >>>= 0
  const bytes = state.memory.bytes()
  if (buf + capacity > bytes.length || used + 4 > bytes.length) return EFAULT
  if (capacity > 0 && buf < used + 4 && used < buf + capacity) return EINVAL
  const current = getcwd.call(state.opts.fs)
  if (typeof current === "number") return current
  const length = pathByteLength(current)
  // Reacquire after the service round trip; another thread may have grown shared memory.
  state.memory.view().setUint32(used, length, true)
  if (length > capacity) return ERANGE
  writePathBytes(current, state.memory.range(buf, length))
  return SUCCESS
}

/** Serve the libc profile's imports from `wasi`. */
export function installLibcProfile(wasi: Wasi): void {
  const state = wasi.state
  const fs = state.opts.fs
  const fdFilestatExt = wasi.descriptorCall(RIGHT_FD_FILESTAT_GET, (resource, ptr: number) =>
    wasi.fdFilestat(resource, ptr, EXTENDED_FILESTAT),
  )
  wasi.extendFilesystem({
    path_filestat_ext: (
      fd: number,
      flags: number,
      ptr: number,
      len: number,
      buf: number,
      bufLen: number,
    ) => {
      if (bufLen >>> 0 !== EXTENDED_FILESTAT.bytes) return EINVAL
      return wasi.pathFilestat(fd, flags, ptr, len, buf, EXTENDED_FILESTAT)
    },
    fd_filestat_ext: (fd: number, ptr: number, bufLen: number) => {
      if (bufLen >>> 0 !== EXTENDED_FILESTAT.bytes) return EINVAL
      return fdFilestatExt(fd, ptr)
    },
    path_access: pathAccess.bind(null, state),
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
        undefined,
        O_NOCTTY | O_WRITE | O_CLOEXEC,
      ),
    path_create_directory_mode: (fd: number, ptr: number, len: number, mode: number) =>
      wasi.createDirectory(fd, ptr, len, (mode >>> 0) & 0o7777),
    path_mkfifo: (fd: number, ptr: number, len: number, mode: number) =>
      wasi.createFifo(fd, ptr, len, (mode >>> 0) & 0o7777),
    path_truncate: (fd: number, ptr: number, len: number, size: bigint) =>
      wasi.truncatePath(fd, ptr, len, BigInt.asIntN(64, size)),
    nprocessors: (out: number) => {
      out >>>= 0
      if (out + Uint32Array.BYTES_PER_ELEMENT > state.memory.bytes().length) return EFAULT
      const info = fs.systemInfo?.() ?? ENOSYS
      if (typeof info === "number") return info
      state.memory.view().setUint32(out, info.cpus, true)
      return SUCCESS
    },
    uname_release: (buf: number, capacity: number) => {
      buf >>>= 0
      capacity >>>= 0
      if (buf + capacity > state.memory.bytes().length) return EFAULT
      const info = fs.systemInfo?.() ?? ENOSYS
      if (typeof info === "number") return info
      const length = pathByteLength(info.release)
      if (capacity <= length) return ERANGE
      const output = state.memory.range(buf, length + 1)
      writePathBytes(info.release, output)
      output[length] = 0
      return SUCCESS
    },
    umask: (mask: number, previousOut: number) => {
      if (!fs.umask) return ENOTSUP
      previousOut >>>= 0
      if (previousOut + 4 > state.memory.bytes().length) return EFAULT
      state.memory.view().setUint32(previousOut, fs.umask((mask >>> 0) & 0o777), true)
      return SUCCESS
    },
    chdir: cwdChdir.bind(null, state),
    fchdir: cwdFchdir.bind(null, state),
    getcwd: cwdGetcwd.bind(null, state),
  })
}

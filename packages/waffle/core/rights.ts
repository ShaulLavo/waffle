import { OpenAccess } from "./open-access.ts";
export const RIGHTS_ALL = 0x1fff_ffffn;
export const RIGHT_FD_DATASYNC = 0x1n;
export const RIGHT_FD_READ = 0x2n;
export const RIGHT_FD_SEEK = 0x4n;
export const RIGHT_FD_FDSTAT_SET_FLAGS = 0x8n;
export const RIGHT_FD_SYNC = 0x10n;
export const RIGHT_FD_TELL = 0x20n;
export const RIGHT_FD_WRITE = 0x40n;
export const RIGHT_FD_ADVISE = 0x80n;
export const RIGHT_FD_ALLOCATE = 0x100n;
export const RIGHT_PATH_CREATE_DIRECTORY = 0x200n;
export const RIGHT_PATH_CREATE_FILE = 0x400n;
export const RIGHT_PATH_LINK_SOURCE = 0x800n;
export const RIGHT_PATH_LINK_TARGET = 0x1000n;
export const RIGHT_PATH_OPEN = 0x2000n;
export const RIGHT_FD_READDIR = 0x4000n;
export const RIGHT_PATH_READLINK = 0x8000n;
export const RIGHT_PATH_RENAME_SOURCE = 0x1_0000n;
export const RIGHT_PATH_RENAME_TARGET = 0x2_0000n;
export const RIGHT_PATH_FILESTAT_GET = 0x4_0000n;
export const RIGHT_PATH_FILESTAT_SET_SIZE = 0x8_0000n;
export const RIGHT_PATH_FILESTAT_SET_TIMES = 0x10_0000n;
export const RIGHT_FD_FILESTAT_GET = 0x20_0000n;
export const RIGHT_FD_FILESTAT_SET_SIZE = 0x40_0000n;
export const RIGHT_FD_FILESTAT_SET_TIMES = 0x80_0000n;
export const RIGHT_PATH_SYMLINK = 0x100_0000n;
export const RIGHT_PATH_REMOVE_DIRECTORY = 0x200_0000n;
export const RIGHT_PATH_UNLINK_FILE = 0x400_0000n;
export const RIGHT_POLL_FD_READWRITE = 0x800_0000n;

export const RIGHT_SOCK_SHUTDOWN = 0x1000_0000n;

export const RIGHT_SOCK_ACCEPT = 0x2000_0000n;

export const RIGHT_FD_FILESTAT_SET_MODE = 0x1_0000_0000n;
export const RIGHT_PATH_FILESTAT_SET_MODE = 0x2_0000_0000n;
export const RIGHTS_SET_MODE = RIGHT_FD_FILESTAT_SET_MODE | RIGHT_PATH_FILESTAT_SET_MODE;
export const RIGHTS_TTY = RIGHTS_ALL & ~(RIGHT_FD_SEEK | RIGHT_FD_TELL);

export interface AliasRightsPair {
  readonly base: bigint;
  readonly inheriting: bigint;
}

const OPEN_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_READDIR;
const OPEN_WRITE_RIGHTS =
  RIGHT_FD_DATASYNC | RIGHT_FD_WRITE | RIGHT_FD_ALLOCATE | RIGHT_FD_FILESTAT_SET_SIZE;

/**
 * Compute the requested `(base, inheriting)` WASI rights for an ordinary POSIX open of `access`
 * mode authorized by a directory with `rootInheriting` (matching `wasi-libc` `openat`).
 */
export function openRequestedWasiRights(
  access: "read" | "write" | "readwrite" | "search",
  rootInheriting: bigint,
): AliasRightsPair {
  let max = (RIGHTS_ALL | RIGHTS_SET_MODE) & ~(OPEN_READ_RIGHTS | OPEN_WRITE_RIGHTS);
  if (access === OpenAccess.READ || access === OpenAccess.READWRITE) max |= OPEN_READ_RIGHTS;
  if (access === OpenAccess.WRITE || access === OpenAccess.READWRITE) max |= OPEN_WRITE_RIGHTS;
  return {
    base: max & rootInheriting,
    inheriting: rootInheriting,
  };
}

/**
 * Capability-intersection rule for reopening non-file descriptors (directories, pipes, terminals,
 * sockets, virtual devices/files). Returns `-2` (`-EACCES`) when required access bits exceed
 * `sourceBase`, or the intersected `(base, inheriting)` pair.
 */
export function resolveNonFileAliasRights(
  sourceBase: bigint,
  sourceInheriting: bigint,
  requestedBase: bigint,
  requestedInheriting: bigint,
  intersectCapabilities: boolean,
  accessMask: bigint,
): AliasRightsPair | -2 {
  if (intersectCapabilities) {
    if ((requestedBase & accessMask & ~sourceBase) !== 0n) return -2;
    return {
      base: requestedBase & sourceBase,
      inheriting: requestedInheriting & sourceInheriting,
    };
  }
  if ((requestedBase & sourceBase) !== requestedBase) return -2;
  if ((requestedInheriting & sourceInheriting) !== requestedInheriting) return -2;
  return { base: requestedBase, inheriting: requestedInheriting };
}

/**
 * Mode-mutation capability rule for reopening a regular-file descriptor alias: keep requested
 * mode-mutation rights only when the source holds them, or return `-76` (`-ENOTCAPABLE`) when
 * `intersectCapabilities` is false.
 */
export function resolveFileAliasModeRights(
  sourceBase: bigint,
  sourceInheriting: bigint,
  requestedBase: bigint,
  requestedInheriting: bigint,
  intersectCapabilities: boolean,
): AliasRightsPair | -76 {
  const unavailableBaseMode = requestedBase & RIGHTS_SET_MODE & ~sourceBase;
  const unavailableInheritingMode = requestedInheriting & RIGHTS_SET_MODE & ~sourceInheriting;
  if (!intersectCapabilities && (unavailableBaseMode || unavailableInheritingMode)) return -76;
  return {
    base: requestedBase & ~unavailableBaseMode,
    inheriting: requestedInheriting & ~unavailableInheritingMode,
  };
}

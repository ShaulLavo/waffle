import { objectFreeze } from "../../proc/intrinsics/core.js";
import {
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  RIGHT_FD_ADVISE,
  RIGHT_FD_ALLOCATE,
  RIGHT_FD_DATASYNC,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_SEEK,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_MODE,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_FILESTAT_SET_TIMES,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_READLINK,
  RIGHT_PATH_REMOVE_DIRECTORY,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_SYMLINK,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_ACCEPT,
} from "../../core/rights.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
} from "./slot-table.js";
import { socketWasiRightsToKernelMask } from "./socket-rights.js";

/**
 * The exact WASI grant a descriptor slot carries: rights base and inheriting, plus the preopen
 * name the slot was announced with. The fs kernel is its only writer. The operation that creates
 * a slot sets it; afterwards it only narrows, and every change bumps the slot generation.
 */
export interface SlotGrant {
  readonly base: bigint;
  readonly inheriting: bigint;
  readonly preopen?: string;
}

/** Every WASI right a descriptor can hold, including Waffle's mode-setting rights. */
export const WASI_GRANT_ALL = RIGHTS_ALL | RIGHTS_SET_MODE | RIGHT_SOCK_ACCEPT;

/** The grant a slot starts with when the operation creating it names no WASI rights. */
export const UNRESTRICTED_GRANT: SlotGrant = { base: WASI_GRANT_ALL, inheriting: WASI_GRANT_ALL };

const WASI_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_READDIR;
const WASI_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE | RIGHT_FD_ALLOCATE;
const WASI_SEEK_RIGHTS = RIGHT_FD_SEEK | RIGHT_FD_TELL;
const WASI_SYNC_RIGHTS = RIGHT_FD_SYNC | RIGHT_FD_DATASYNC;
const WASI_STAT_RIGHTS =
  RIGHT_FD_FILESTAT_GET |
  RIGHT_FD_FILESTAT_SET_TIMES |
  RIGHT_FD_FILESTAT_SET_MODE |
  RIGHT_PATH_CREATE_DIRECTORY |
  RIGHT_PATH_CREATE_FILE |
  RIGHT_PATH_LINK_SOURCE |
  RIGHT_PATH_LINK_TARGET |
  RIGHT_PATH_OPEN |
  RIGHT_PATH_READLINK |
  RIGHT_PATH_RENAME_SOURCE |
  RIGHT_PATH_RENAME_TARGET |
  RIGHT_PATH_FILESTAT_GET |
  RIGHT_PATH_FILESTAT_SET_SIZE |
  RIGHT_PATH_FILESTAT_SET_TIMES |
  RIGHT_PATH_FILESTAT_SET_MODE |
  RIGHT_PATH_SYMLINK |
  RIGHT_PATH_REMOVE_DIRECTORY |
  RIGHT_PATH_UNLINK_FILE;
/** Kernel rights every descriptor keeps whatever its WASI grant (operations check them elsewhere). */
const KERNEL_RIGHTS_ALWAYS =
  FD_RIGHT_LOCK | FD_RIGHT_IOCTL | FD_RIGHT_SOCK | FD_RIGHT_SOCK_SHUTDOWN;

/** The kernel `FD_RIGHT_*` projection of a WASI rights base. */
export function wasiRightsToKernelMask(wasiBase: bigint, socket: boolean): bigint {
  if (socket) return socketWasiRightsToKernelMask(wasiBase);
  let mask = KERNEL_RIGHTS_ALWAYS;
  if ((wasiBase & WASI_READ_RIGHTS) !== 0n) mask |= FD_RIGHT_READ;
  if ((wasiBase & WASI_WRITE_RIGHTS) !== 0n) mask |= FD_RIGHT_WRITE;
  if ((wasiBase & (WASI_SEEK_RIGHTS | RIGHT_POLL_FD_READWRITE)) !== 0n) mask |= FD_RIGHT_SEEK;
  if ((wasiBase & (WASI_STAT_RIGHTS | RIGHT_POLL_FD_READWRITE | RIGHT_FD_ADVISE)) !== 0n) {
    mask |= FD_RIGHT_STAT;
  }
  if ((wasiBase & RIGHT_FD_FDSTAT_SET_FLAGS) !== 0n) mask |= FD_RIGHT_SET_FLAGS;
  if ((wasiBase & WASI_SYNC_RIGHTS) !== 0n) mask |= FD_RIGHT_SYNC;
  if ((wasiBase & RIGHT_POLL_FD_READWRITE) !== 0n) mask |= FD_RIGHT_POLL;
  return mask;
}

/** For each kernel `FD_RIGHT_*` bit, the WASI rights whose projection needs it (lazily built). */
const kernelRightDependents = new Map<boolean, ReadonlyMap<bigint, bigint>>();

function dependentsFor(socket: boolean): ReadonlyMap<bigint, bigint> {
  const cached = kernelRightDependents.get(socket);
  if (cached) return cached;
  const always = wasiRightsToKernelMask(0n, socket);
  const dependents = new Map<bigint, bigint>();
  for (let bit = 1n; bit <= WASI_GRANT_ALL; bit <<= 1n) {
    if ((WASI_GRANT_ALL & bit) === 0n) continue;
    addDependent(dependents, bit, wasiRightsToKernelMask(bit, socket) & ~always);
  }
  kernelRightDependents.set(socket, dependents);
  return dependents;
}

function addDependent(dependents: Map<bigint, bigint>, wasiBit: bigint, required: bigint): void {
  for (let right = 1n; right <= required; right <<= 1n) {
    if ((required & right) === 0n) continue;
    dependents.set(right, (dependents.get(right) ?? 0n) | wasiBit);
  }
}

/**
 * The widest WASI rights base whose kernel projection stays within `kernelRights`: the inverse of
 * `wasiRightsToKernelMask`. A slot's grant never claims a right its kernel rights cannot serve.
 */
export function wasiBaseWithin(kernelRights: bigint, socket: boolean): bigint {
  let base = WASI_GRANT_ALL;
  for (const [right, wasi] of dependentsFor(socket)) {
    if ((kernelRights & right) === 0n) base &= ~wasi;
  }
  return base;
}

/** What a slot's kernel rights describe when they bound its grant. */
export const GrantTarget = objectFreeze({
  FILE: NodeKinds.FILE,
  DIRECTORY: NodeKinds.DIRECTORY,
  SOCKET: NodeKinds.SOCKET,
} as const);
export type GrantTargetValue = (typeof GrantTarget)[keyof typeof GrantTarget];

/**
 * Rights the kernel refuses through the description's access mode with a POSIX errno (as
 * `ftruncate` on a read-only description does), so a grant keeps them whatever the access mode.
 */
const ACCESS_MODE_RIGHTS = RIGHT_FD_FILESTAT_SET_SIZE | RIGHT_FD_ALLOCATE;
/** A directory refuses data writes by its kind, so its grant keeps the write rights it passes on. */
const DIRECTORY_WRITE_RIGHTS = RIGHT_FD_WRITE | ACCESS_MODE_RIGHTS;

function kernelBoundBase(kernelRights: bigint, target: GrantTargetValue): bigint {
  if (target === GrantTarget.SOCKET) return wasiBaseWithin(kernelRights, true);
  const within = wasiBaseWithin(kernelRights, false);
  if (target === GrantTarget.DIRECTORY) return within | DIRECTORY_WRITE_RIGHTS;
  return within | ACCESS_MODE_RIGHTS;
}

/**
 * `grant` with its base bounded by what `kernelRights` can serve for `target`; inheriting is
 * unchanged. Every slot's grant passes through this when the slot is created.
 */
export function grantWithinKernelRights(
  grant: SlotGrant,
  kernelRights: bigint,
  target: GrantTargetValue,
): SlotGrant {
  const base = grant.base & kernelBoundBase(kernelRights, target);
  if (base === grant.base) return grant;
  return { ...grant, base };
}

/** `grant` with base and inheriting intersected with the requested masks; never widens. */
export function narrowGrant(grant: SlotGrant, base: bigint, inheriting: bigint): SlotGrant {
  return {
    base: grant.base & base,
    inheriting: grant.inheriting & inheriting,
    ...(grant.preopen === undefined ? {} : { preopen: grant.preopen }),
  };
}

/** What a WASI `path_open` asks of its directory slot and of the slot it creates. */
export interface OpenGrantRequest {
  readonly base: bigint;
  readonly inheriting: bigint;
  readonly create: boolean;
  readonly truncate: boolean;
}

/**
 * Authorize a WASI `path_open` against its directory slot's current grant, and return the new
 * slot's grant. The directory must hold `path_open` (plus `path_create_file` to create and
 * `path_filestat_set_size` to truncate) and the requested rights must lie within its inheriting
 * rights. Fails with `ENOTCAPABLE` otherwise.
 */
export function authorizeOpenGrant(directory: SlotGrant, request: OpenGrantRequest): SlotGrant {
  let required = RIGHT_PATH_OPEN;
  if (request.create) required |= RIGHT_PATH_CREATE_FILE;
  if (request.truncate) required |= RIGHT_PATH_FILESTAT_SET_SIZE;
  if ((directory.base & required) !== required) {
    throw new VfsErrnoError(Errno.ENOTCAPABLE, "Directory grant lacks the open right");
  }
  if (
    (request.base & directory.inheriting) !== request.base ||
    (request.inheriting & directory.inheriting) !== request.inheriting
  ) {
    throw new VfsErrnoError(Errno.ENOTCAPABLE, "Requested rights exceed the directory grant");
  }
  return { base: request.base, inheriting: request.inheriting };
}

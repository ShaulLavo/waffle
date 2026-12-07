import {
  FilesystemError,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
  F_RDLCK,
  F_WRLCK,
  F_UNLCK,
  type DescriptorControl,
  type FileHandle,
  type FileLockConflict,
  type FileLockSystem,
  type RetainIntent,
  type SlotCacheSnapshot,
} from "../../core/filesystem.js";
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
import { isCanonicalPath } from "../../core/path-bytes.js";
import { ExecutionUnwind } from "../../core/unwind.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  FD_FLAG_CLOEXEC,
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
} from "../kernel/ofd.js";
import { SlotAccess, type SharedSlotSnapshot } from "../kernel/slot-table.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { FcntlFdCmd, OpenFlagBit } from "../transport/lane-layout.js";
import type { DirectoryEntry as VfsDirectoryEntry } from "../types.js";
import { posixToWasiErrno, toWasiDirent, type WasiDirent } from "./errno-map.js";

/**
 * Cookies one open directory has handed out, each naming the entry it resumes after. An entry
 * keeps its cookie across rescans, and no cookie expires while the descriptor is open: closing
 * the descriptor drops the whole cursor.
 */
export interface DirCursor {
  readonly names: Map<bigint, Uint8Array>;
  readonly cookies: Map<string, bigint>;
  next: bigint;
}

/** Lossless map key for raw entry-name bytes (at most NAME_MAX, so one call suffices). */
function nameKey(name: Uint8Array): string {
  return String.fromCharCode.apply(null, name as unknown as number[]);
}

export function splitParentAndLeaf(path: string): {
  readonly parent: string;
  readonly leaf: string;
  readonly trailingSlash: boolean;
  readonly terminalDot: boolean;
} {
  const trailingSlash = path.length > 1 && path.endsWith("/");
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end--;
  const trimmed = path.slice(0, end);
  const slash = trimmed.lastIndexOf("/");
  const leaf = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  let parent = "";
  if (slash === 0) parent = "/";
  else if (slash > 0) parent = trimmed.slice(0, slash);
  const terminalDot = leaf === "." || leaf === "..";
  return { parent, leaf, trailingSlash, terminalDot };
}

export function joinRel(parent: string, name: string): string {
  if (!parent || parent === ".") return name;
  if (parent === "/") return `/${name}`;
  return `${parent}/${name}`;
}

/** Drop only empty and `.` components: `..` after a symlink names the link target's parent, so
 * the kernel walk resolves it, never lexical folding. */
export function preopenPath(path: string): string {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return `/${parts.join("/")}`;
}

/** Host string ingress rejects alternate spellings of the same bytes before any mutation. */
export function canonical(...paths: readonly string[]): boolean {
  return paths.every(isCanonicalPath);
}

export function mapErrno(err: unknown): number {
  if (err instanceof VfsErrnoError) return posixToWasiErrno(err.errno);
  if (err instanceof FilesystemError) return err.errno;
  return 29;
}

/** A fatal signal unwinds through a lock wait; it is control flow, never a lock errno. */
function lockErrno(err: unknown): number {
  if (err instanceof ExecutionUnwind) throw err;
  return mapErrno(err);
}

function decodeFlockOp(op: number): "unlock" | "shared" | "exclusive" | null {
  const base = op & ~LOCK_NB;
  if (base === LOCK_UN) return "unlock";
  if (base === LOCK_SH) return "shared";
  if (base === LOCK_EX) return "exclusive";
  return null;
}

function decodeRangeLockType(type: number): "unlock" | "shared" | "exclusive" | null {
  if (type === F_UNLCK) return "unlock";
  if (type === F_RDLCK) return "shared";
  if (type === F_WRLCK) return "exclusive";
  return null;
}

export function copySliceIntoChunks(
  src: Uint8Array,
  offset: number,
  chunks: readonly Uint8Array[],
): number {
  let pos = offset;
  let copied = 0;
  for (const dst of chunks) {
    if (pos >= src.byteLength) break;
    const take = Math.min(dst.byteLength, src.byteLength - pos);
    if (take <= 0) continue;
    dst.set(src.subarray(pos, pos + take), 0);
    pos += take;
    copied += take;
  }
  return copied;
}

export function copyChunksPrefix(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let off = 0;
  for (const c of chunks) {
    if (off >= length) break;
    const take = Math.min(c.byteLength, length - off);
    if (take <= 0) continue;
    out.set(c.subarray(0, take), off);
    off += take;
  }
  return out;
}

export function pushDirent(
  records: WasiDirent[],
  cookie: bigint,
  ino: bigint,
  name: Uint8Array,
): number {
  records.push({ cookie, ino, kind: "directory", nameBytes: name });
  return 24 + name.byteLength;
}

/** The entry's cookie, minted on its first appearance in this open directory. */
function cookieFor(cursor: DirCursor, name: Uint8Array): bigint {
  const key = nameKey(name);
  const existing = cursor.cookies.get(key);
  if (existing !== undefined) return existing;
  const cookie = cursor.next++;
  cursor.cookies.set(key, cookie);
  cursor.names.set(cookie, name);
  return cookie;
}

/** Issue a cookie per entry while room remains; returns the room left. */
export function takeDirents(
  cursor: DirCursor,
  entries: readonly VfsDirectoryEntry[],
  room: number,
  records: WasiDirent[],
): number {
  for (const entry of entries) {
    if (room <= 0) break;
    records.push(toWasiDirent(cookieFor(cursor, entry.name), entry));
    room -= 24 + entry.name.byteLength;
  }
  return room;
}

/** Cache entries grouped by descriptor incarnation, so closing one drops exactly its entries. */
export class ScopedCache<V> {
  private readonly scopes = new Map<number, Map<string, V>>();
  private size = 0;

  constructor(private readonly limit: number) {}

  get(scope: number | undefined, key: string): V | undefined {
    return scope === undefined ? undefined : this.scopes.get(scope)?.get(key);
  }

  set(scope: number | undefined, key: string, value: V): void {
    if (scope === undefined) return;
    if (this.size >= this.limit) this.clear();
    let bucket = this.scopes.get(scope);
    if (!bucket) {
      bucket = new Map();
      this.scopes.set(scope, bucket);
    }
    if (!bucket.has(key)) this.size++;
    bucket.set(key, value);
  }

  drop(scope: number): void {
    const bucket = this.scopes.get(scope);
    if (!bucket) return;
    this.size -= bucket.size;
    this.scopes.delete(scope);
  }

  clear(): void {
    this.scopes.clear();
    this.size = 0;
  }
}

export function encodeIntentOpenFlags(
  access: "read" | "write" | "readwrite",
  intent?: Pick<RetainIntent, "append" | "sync" | "nonblock">,
): number {
  let flags = 0;
  if (access !== "write") flags |= OpenFlagBit.READ;
  if (access !== "read") flags |= OpenFlagBit.WRITE;
  if (intent?.append) flags |= OpenFlagBit.APPEND;
  if (intent?.sync) flags |= OpenFlagBit.SYNC;
  if (intent?.nonblock) flags |= OpenFlagBit.NONBLOCK;
  return flags;
}

export function createVfsLockAdapter(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  lookupOpenFd: (handle: FileHandle) => number | null,
): FileLockSystem {
  return {
    flock: (handle, _ofdId, operation, control) => {
      const fd = requireOpenFd(handle);
      if (fd === null) return 8;
      const mode = decodeFlockOp(operation);
      if (!mode) return 28;
      try {
        client.flockSync(fd, mode, (operation & LOCK_NB) !== 0, control);
        return 0;
      } catch (err) {
        return lockErrno(err);
      }
    },
    setRangeLock: (handle, ofdId, _pid, range, blocking, control) => {
      const fd = requireOpenFd(handle);
      if (fd === null) return 8;
      const type = decodeRangeLockType(range.type);
      if (!type) return 28;
      try {
        client.fcntlLockSync(fd, {
          style: ofdId ? "ofd" : "posix",
          type,
          ...(range.whence ? { whence: range.whence } : {}),
          start: BigInt(range.start),
          length: BigInt(range.len),
          wait: blocking,
          ...(control ? { control } : {}),
        });
        return 0;
      } catch (err) {
        return lockErrno(err);
      }
    },
    getRangeLock: (handle, ofdId, range): FileLockConflict | number => {
      const fd = requireOpenFd(handle);
      if (fd === null) return 8;
      const type = decodeRangeLockType(range.type);
      if (!type || type === "unlock") return 28;
      try {
        const conflict = client.fcntlGetLockSync(fd, {
          style: ofdId ? "ofd" : "posix",
          type,
          ...(range.whence ? { whence: range.whence } : {}),
          start: BigInt(range.start),
          length: BigInt(range.len),
        });
        if (!conflict) {
          return { type: F_UNLCK, pid: 0, start: Number(range.start), len: Number(range.len) };
        }
        return {
          type: conflict.type === "exclusive" ? F_WRLCK : F_RDLCK,
          pid: conflict.pid,
          start: Number(conflict.start),
          len: Number(conflict.length),
        };
      } catch (err) {
        return lockErrno(err);
      }
    },
    releaseOfd: () => {},
    // POSIX close semantics: closing any descriptor drops the process's record locks on the
    // inode, even when a WASI dup keeps the shared kernel descriptor open.
    releasePosix: (handle) => {
      const fd = lookupOpenFd(handle);
      if (fd === null) return;
      try {
        client.fcntlLockSync(fd, { style: "posix", type: "unlock" });
      } catch {
        // A closed lane or exited process has already released them in the kernel.
      }
    },
  };
}

const WASI_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_READDIR;
const WASI_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE | RIGHT_FD_ALLOCATE;
const WASI_SEEK_RIGHTS = RIGHT_FD_SEEK | RIGHT_FD_TELL;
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
const WASI_ALL_RIGHTS = RIGHTS_ALL | RIGHTS_SET_MODE | RIGHT_SOCK_ACCEPT;
const WASI_KERNEL_READ_KEEP = WASI_READ_RIGHTS | RIGHT_PATH_OPEN;
const WASI_KERNEL_SEEK_KEEP = WASI_SEEK_RIGHTS | RIGHT_POLL_FD_READWRITE;
const WASI_KERNEL_STAT_KEEP =
  WASI_STAT_RIGHTS | RIGHT_FD_FDSTAT_SET_FLAGS | RIGHT_FD_ADVISE | RIGHT_POLL_FD_READWRITE;
const WASI_KERNEL_SYNC_KEEP = RIGHT_FD_SYNC | RIGHT_FD_DATASYNC;

function wasiRightsToKernelMask(wasiBase: bigint): bigint {
  let mask = FD_RIGHT_LOCK | FD_RIGHT_IOCTL | FD_RIGHT_SOCK;
  if ((wasiBase & WASI_KERNEL_READ_KEEP) !== 0n) mask |= FD_RIGHT_READ;
  if ((wasiBase & WASI_WRITE_RIGHTS) !== 0n) mask |= FD_RIGHT_WRITE;
  if ((wasiBase & WASI_KERNEL_SEEK_KEEP) !== 0n) mask |= FD_RIGHT_SEEK;
  if ((wasiBase & WASI_KERNEL_STAT_KEEP) !== 0n) mask |= FD_RIGHT_STAT;
  if ((wasiBase & WASI_KERNEL_SYNC_KEEP) !== 0n) mask |= FD_RIGHT_SYNC;
  if ((wasiBase & RIGHT_POLL_FD_READWRITE) !== 0n) mask |= FD_RIGHT_POLL;
  return mask;
}

function slotAccessToWasiMask(access: number): bigint {
  let mask = WASI_ALL_RIGHTS;
  if ((access & SlotAccess.READ) === 0) mask &= ~WASI_READ_RIGHTS;
  if ((access & SlotAccess.WRITE) === 0) mask &= ~WASI_WRITE_RIGHTS;
  if ((access & SlotAccess.SEEK) === 0) mask &= ~WASI_SEEK_RIGHTS;
  if ((access & SlotAccess.STAT) === 0) mask &= ~WASI_STAT_RIGHTS;
  return mask;
}

function toSlotCacheSnapshot(snapshot: SharedSlotSnapshot): SlotCacheSnapshot {
  return {
    generation: snapshot.generation,
    descId: snapshot.descId,
    cloexec: snapshot.cloexec,
    access: snapshot.access,
    rightsMask: slotAccessToWasiMask(snapshot.access),
  };
}

function isBadFdError(err: unknown): boolean {
  return err instanceof VfsErrnoError && err.errno === Errno.EBADF;
}

export function createVfsDescriptorControl(
  client: VfsGuestClient,
  lookupOpenFd: (handle: FileHandle) => number | null,
): DescriptorControl {
  return {
    kernelFdFor: (handle) => lookupOpenFd(handle) ?? undefined,
    readSlot: (kernelFd) => {
      const status = client.readSlotStatus(kernelFd);
      if (status === undefined || status === "closed") return status;
      return toSlotCacheSnapshot(status);
    },
    pinSlot: (kernelFd, requiredAccess = 0) => {
      const snapshot = client.pinSlot(kernelFd, undefined, requiredAccess);
      return snapshot ? toSlotCacheSnapshot(snapshot) : undefined;
    },
    unpinSlot: () => {
      client.unpinSlot();
    },
    dupFd: (kernelFd, cloexec) => {
      try {
        if (cloexec) {
          return Number(client.fcntlFdSync(kernelFd, FcntlFdCmd.F_DUPFD_CLOEXEC, 0n));
        }
        return client.dupSync(kernelFd);
      } catch (err) {
        if (err instanceof VfsErrnoError) return -posixToWasiErrno(err.errno);
        throw err;
      }
    },
    dup2Fd: (oldKernelFd, newKernelFd, cloexec) => {
      try {
        return client.dup2Sync(oldKernelFd, newKernelFd, { cloexec });
      } catch (err) {
        if (err instanceof VfsErrnoError) return -posixToWasiErrno(err.errno);
        throw err;
      }
    },
    closeFd: (kernelFd, expectedDescId) => {
      if (expectedDescId !== undefined) {
        const status = client.readSlotStatus(kernelFd);
        if (status === "closed" || (status !== undefined && status.descId !== expectedDescId)) {
          return;
        }
      }
      try {
        client.closeFdSync(kernelFd);
      } catch {
        // Best-effort cleanup on close when lane is revoked or already closed.
      }
    },
    getCloexec: (kernelFd) => {
      try {
        return (Number(client.fcntlFdSync(kernelFd, FcntlFdCmd.F_GETFD)) & FD_FLAG_CLOEXEC) !== 0;
      } catch (err) {
        if (isBadFdError(err)) return undefined;
        throw err;
      }
    },
    setCloexec: (kernelFd, cloexec) => {
      try {
        client.fcntlFdSync(kernelFd, FcntlFdCmd.F_SETFD, cloexec ? BigInt(FD_FLAG_CLOEXEC) : 0n);
        return true;
      } catch (err) {
        if (isBadFdError(err)) return false;
        throw err;
      }
    },
    attenuateRights: (kernelFd, wasiBase) => {
      try {
        client.fcntlFdSync(kernelFd, FcntlFdCmd.ATTENUATE_RIGHTS, wasiRightsToKernelMask(wasiBase));
        return true;
      } catch (err) {
        if (isBadFdError(err)) return false;
        throw err;
      }
    },
  };
}

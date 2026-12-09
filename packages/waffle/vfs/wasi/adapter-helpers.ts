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
  type FileStat,
  type KernelBinding,
  type RetainIntent,
  type SlotCacheSnapshot,
  type WatchBatch,
  type WatchDrainResult,
  type WatchFileSystem,
} from "../../core/filesystem.js";
import { atomicsLoad, atomicsStore } from "../../proc/intrinsics/core.js";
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
  RIGHT_SOCK_SHUTDOWN,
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
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
} from "../kernel/ofd.js";
import { SlotAccess, type SharedSlotSnapshot } from "../kernel/slot-table.js";
import { socketWasiRightsToKernelMask } from "../kernel/socket-rights.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import type { SerializedGuestWatchBatch, SerializedGuestWatchEntry } from "../transport/codec.js";
import {
  FcntlFdCmd,
  LaneState,
  OpenFlagBit,
  openAccessFlags,
  VfsOpcode,
  WORD_OWNER_EPOCH,
  WORD_STATE,
  WORD_WATCH_CELLS_BASE,
  WORD_WATCH_KICK_ARMED,
} from "../transport/lane-layout.js";
import { KickFlag } from "../../proc/intrinsics/host.js";
import { type DirectoryEntry as VfsDirectoryEntry, LockStyle } from "../types.js";
import {
  posixToWasiErrno,
  toWasiDirent,
  wasiErrnoFromError,
  type WasiDirent,
} from "./errno-map.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";
import { WatchBatchKind } from "../../core/watch-batch-kind.js";
export { wasiErrnoFromError as mapErrno };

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

/** A fatal signal unwinds through a lock wait; it is control flow, never a lock errno. */
function lockErrno(err: unknown): number {
  if (err instanceof ExecutionUnwind) throw err;
  return wasiErrnoFromError(err);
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
  records.push({ cookie, ino, kind: NodeKinds.DIRECTORY, nameBytes: name });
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
  let flags = openAccessFlags(access);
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
          style: ofdId ? LockStyle.OFD : LockStyle.POSIX,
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
          style: ofdId ? LockStyle.OFD : LockStyle.POSIX,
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
        client.fcntlLockSync(fd, { style: LockStyle.POSIX, type: "unlock" });
      } catch {
        // A closed lane or exited process has already released them in the kernel.
      }
    },
  };
}

const WASI_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_READDIR;
const WASI_WRITE_DATA_RIGHTS = RIGHT_FD_WRITE;
const WASI_WRITE_SIZE_RIGHTS = RIGHT_FD_FILESTAT_SET_SIZE | RIGHT_FD_ALLOCATE;
const WASI_WRITE_RIGHTS = WASI_WRITE_DATA_RIGHTS | WASI_WRITE_SIZE_RIGHTS;
const WASI_SEEK_RIGHTS = RIGHT_FD_SEEK | RIGHT_FD_TELL;
const WASI_SYNC_RIGHTS = RIGHT_FD_SYNC | RIGHT_FD_DATASYNC;
const WASI_POLL_RIGHTS = RIGHT_POLL_FD_READWRITE;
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
const WASI_POLL_REQUIRED_ACCESS = SlotAccess.POLL | SlotAccess.STAT | SlotAccess.SEEK;

function wasiRightsToKernelMask(wasiBase: bigint, nodeKind: FileStat["kind"]): bigint {
  if (nodeKind === NodeKinds.SOCKET) return socketWasiRightsToKernelMask(wasiBase);
  let mask = FD_RIGHT_LOCK | FD_RIGHT_IOCTL | FD_RIGHT_SOCK | FD_RIGHT_SOCK_SHUTDOWN;
  if ((wasiBase & WASI_READ_RIGHTS) !== 0n) mask |= FD_RIGHT_READ;
  if ((wasiBase & WASI_WRITE_RIGHTS) !== 0n) mask |= FD_RIGHT_WRITE;
  if ((wasiBase & (WASI_SEEK_RIGHTS | WASI_POLL_RIGHTS)) !== 0n) mask |= FD_RIGHT_SEEK;
  if ((wasiBase & (WASI_STAT_RIGHTS | WASI_POLL_RIGHTS | RIGHT_FD_ADVISE)) !== 0n) {
    mask |= FD_RIGHT_STAT;
  }
  if ((wasiBase & RIGHT_FD_FDSTAT_SET_FLAGS) !== 0n) mask |= FD_RIGHT_SET_FLAGS;
  if ((wasiBase & WASI_SYNC_RIGHTS) !== 0n) mask |= FD_RIGHT_SYNC;
  if ((wasiBase & WASI_POLL_RIGHTS) !== 0n) mask |= FD_RIGHT_POLL;
  return mask;
}

function socketSlotAccessToWasiMask(access: number): bigint {
  let mask = WASI_ALL_RIGHTS;
  if ((access & SlotAccess.READ) === 0) mask &= ~RIGHT_FD_READ;
  if ((access & SlotAccess.WRITE) === 0) mask &= ~RIGHT_FD_WRITE;
  if ((access & SlotAccess.STAT) === 0) mask &= ~RIGHT_FD_FILESTAT_GET;
  if ((access & SlotAccess.SET_FLAGS) === 0) mask &= ~RIGHT_FD_FDSTAT_SET_FLAGS;
  if ((access & SlotAccess.POLL) === 0) mask &= ~RIGHT_POLL_FD_READWRITE;
  if ((access & SlotAccess.CONNECT) === 0) mask &= ~RIGHT_SOCK_ACCEPT;
  if ((access & SlotAccess.SHUTDOWN) === 0) mask &= ~RIGHT_SOCK_SHUTDOWN;
  return mask;
}

function slotAccessToWasiMask(
  access: number,
  includeSizeWrite: boolean,
  nodeKind: FileStat["kind"],
): bigint {
  if (nodeKind === NodeKinds.SOCKET) return socketSlotAccessToWasiMask(access);
  let mask = WASI_ALL_RIGHTS;
  const isDirectory = nodeKind === NodeKinds.DIRECTORY;
  if ((access & SlotAccess.READ) === 0) mask &= ~WASI_READ_RIGHTS;
  if (!isDirectory && (access & SlotAccess.WRITE) === 0) {
    mask &= ~(includeSizeWrite ? WASI_WRITE_RIGHTS : WASI_WRITE_DATA_RIGHTS);
  }
  if ((access & SlotAccess.SEEK) === 0) mask &= ~WASI_SEEK_RIGHTS;
  if ((access & SlotAccess.STAT) === 0) mask &= ~WASI_STAT_RIGHTS;
  if ((access & SlotAccess.SET_FLAGS) === 0) mask &= ~RIGHT_FD_FDSTAT_SET_FLAGS;
  if ((access & SlotAccess.SYNC) === 0) mask &= ~WASI_SYNC_RIGHTS;
  if ((access & WASI_POLL_REQUIRED_ACCESS) !== WASI_POLL_REQUIRED_ACCESS) {
    mask &= ~WASI_POLL_RIGHTS;
  }
  return mask;
}

function toSlotCacheSnapshot(
  snapshot: SharedSlotSnapshot,
  nodeKind: FileStat["kind"],
): SlotCacheSnapshot {
  return {
    generation: snapshot.generation,
    descId: snapshot.descId,
    slotIncarnation: snapshot.slotIncarnation,
    slotKind: snapshot.kind,
    endpointId: snapshot.endpointId,
    cloexec: snapshot.cloexec,
    nonBlock: snapshot.nonBlock,
    access: snapshot.access,
    writable: (snapshot.access & SlotAccess.WRITE) !== 0,
    initialRightsMask: slotAccessToWasiMask(snapshot.access, false, nodeKind),
    rightsMask: slotAccessToWasiMask(snapshot.access, true, nodeKind),
  };
}

interface OpenHandleInfo {
  readonly fd: number;
  readonly nodeKind: FileStat["kind"];
  readonly refCount: number;
  readonly slotIncarnation: number | undefined;
}

interface VfsDescriptorControlHost {
  inspectOpenHandle(handle: FileHandle): OpenHandleInfo | undefined;
  retainOpenHandle(handle: FileHandle): void;
  releaseOpenHandle(handle: FileHandle): void;
  discardOpenHandle(handle: FileHandle): void;
  adoptDuplicatedFd(fd: number, nodeKind: FileStat["kind"]): FileHandle;
  replaceAfterDup2(dstHandle: FileHandle, newFd: number, nodeKind: FileStat["kind"]): FileHandle;
}

function liveSnapshot(
  client: VfsGuestClient,
  fd: number,
  nodeKind: FileStat["kind"],
  expectedIncarnation?: number,
): SlotCacheSnapshot | undefined {
  const status = client.readSlotStatus(fd);
  if (status === undefined || status === SLOT_CLOSED) return undefined;
  if (
    expectedIncarnation !== undefined &&
    expectedIncarnation !== 0 &&
    status.slotIncarnation !== expectedIncarnation
  ) {
    return undefined;
  }
  return toSlotCacheSnapshot(status, nodeKind);
}

export function createVfsDescriptorControl(
  client: VfsGuestClient,
  host: VfsDescriptorControlHost,
): DescriptorControl {
  const bindingFor = (
    handle: FileHandle,
    fd: number,
    nodeKind: FileStat["kind"],
    expectedIncarnation?: number,
  ): KernelBinding => ({
    handle,
    kernelFd: fd,
    snapshot: liveSnapshot(client, fd, nodeKind, expectedIncarnation),
  });
  return {
    inspectHandle: (handle) => {
      const info = host.inspectOpenHandle(handle);
      return info ? bindingFor(handle, info.fd, info.nodeKind, info.slotIncarnation) : undefined;
    },
    retainHandle: (handle) => host.retainOpenHandle(handle),
    releaseHandle: (handle) => host.releaseOpenHandle(handle),
    dupHandle: (srcHandle, cloexec, options) => {
      const src = host.inspectOpenHandle(srcHandle);
      if (!src) return -8;
      try {
        const expectedSrcIncarnation = options?.expectedSrcIncarnation ?? src.slotIncarnation;
        const attenuateRights =
          options?.attenuateWasiRights !== undefined
            ? wasiRightsToKernelMask(options.attenuateWasiRights, src.nodeKind)
            : undefined;
        const newFd = client.dupSync(src.fd, {
          cloexec,
          expectedSrcIncarnation,
          attenuateRights,
        });
        const handle = host.adoptDuplicatedFd(newFd, src.nodeKind);
        return bindingFor(handle, newFd, src.nodeKind);
      } catch (err) {
        if (err instanceof VfsErrnoError) return -posixToWasiErrno(err.errno);
        throw err;
      }
    },
    adoptKernelFd: (kernelFd, nodeKind) => {
      const handle = host.adoptDuplicatedFd(kernelFd, nodeKind);
      return bindingFor(handle, kernelFd, nodeKind);
    },
    discardHandle: (handle) => host.discardOpenHandle(handle),
    dup2Handle: (srcHandle, dstHandle, cloexec) => {
      const src = host.inspectOpenHandle(srcHandle);
      if (!src) return -8;
      const dst = host.inspectOpenHandle(dstHandle);
      if (!dst) return "stale-dst";
      if (dst.refCount > 1) return "held-dst";
      if (dst.slotIncarnation === undefined) return "stale-dst";
      try {
        const newFd = client.dup2Sync(src.fd, dst.fd, {
          cloexec,
          expectedSrcIncarnation: src.slotIncarnation,
          expectedDestIncarnation: dst.slotIncarnation,
        });
        const handle = host.replaceAfterDup2(dstHandle, newFd, src.nodeKind);
        return bindingFor(handle, newFd, src.nodeKind);
      } catch (err) {
        if (err instanceof VfsErrnoError) {
          if (err.errno === Errno.ESTALE) return "stale-dst";
          return -posixToWasiErrno(err.errno);
        }
        throw err;
      }
    },
    readSlot: (handle) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return SLOT_CLOSED;
      const status = client.readSlotStatus(info.fd);
      if (status === undefined || status === SLOT_CLOSED) return status;
      if (
        info.slotIncarnation !== undefined &&
        info.slotIncarnation !== 0 &&
        status.slotIncarnation !== info.slotIncarnation
      ) {
        return SLOT_CLOSED;
      }
      return toSlotCacheSnapshot(status, info.nodeKind);
    },
    pinSlot: (handle, requiredAccess = 0) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return undefined;
      const snapshot = client.pinSlot(info.fd, undefined, requiredAccess, info.slotIncarnation);
      if (!snapshot) return undefined;
      return toSlotCacheSnapshot(snapshot, info.nodeKind);
    },
    unpinSlot: () => {
      client.unpinSlot();
    },
    getCloexec: (handle) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return undefined;
      try {
        return (Number(client.fcntlFdSync(info.fd, FcntlFdCmd.F_GETFD)) & FD_FLAG_CLOEXEC) !== 0;
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBADF) return undefined;
        throw err;
      }
    },
    setCloexec: (handle, cloexec) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return 8;
      try {
        client.fcntlFdSync(
          info.fd,
          FcntlFdCmd.F_SETFD,
          cloexec ? BigInt(FD_FLAG_CLOEXEC) : 0n,
          info.slotIncarnation ?? 0,
        );
        return 0;
      } catch (err) {
        if (err instanceof VfsErrnoError) return posixToWasiErrno(err.errno);
        throw err;
      }
    },
    attenuateRights: (handle, wasiBase) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return 8;
      try {
        client.fcntlFdSync(
          info.fd,
          FcntlFdCmd.ATTENUATE_RIGHTS,
          wasiRightsToKernelMask(wasiBase, info.nodeKind),
          info.slotIncarnation ?? 0,
        );
        return 0;
      } catch (err) {
        if (err instanceof VfsErrnoError) return posixToWasiErrno(err.errno);
        throw err;
      }
    },
  };
}

function decodeWatchBatch(raw: SerializedGuestWatchBatch): WatchBatch {
  if (raw.kind === WatchBatchKind.overflow) return { kind: WatchBatchKind.overflow, events: [] };
  if (raw.kind === WatchBatchKind.closed) return { kind: WatchBatchKind.closed, events: [] };
  return {
    kind: WatchBatchKind.events,
    events: raw.events.map((event) => ({
      type: event.type,
      id: BigInt(event.id),
      name: event.name,
    })),
  };
}

export function createVfsWatchAdapter(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
): WatchFileSystem {
  const cells = new Int32Array(client.view.sab, WORD_WATCH_CELLS_BASE * 4, 4);
  const ctrl = client.view.ctrl;
  const ownerEpoch = client.ownerEpoch;
  const decoder = new TextDecoder();
  const read = (id: number): WatchBatch => {
    const reply = client.invokeSync(VfsOpcode.WATCH_READ, 0, BigInt(id), 0n, 0n);
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno));
    return decodeWatchBatch(JSON.parse(decoder.decode(reply.payload)));
  };
  const drainEntry = (entry: SerializedGuestWatchEntry): WatchDrainResult["entries"][number] => {
    if (entry.kind !== "read") return { id: entry.id, batch: decodeWatchBatch(entry) };
    try {
      return { id: entry.id, batch: read(entry.id) };
    } catch (error) {
      if (!(error instanceof FilesystemError)) throw error;
      return { id: entry.id, errno: error.errno };
    }
  };
  return {
    cells,
    get revoked() {
      return (
        atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== ownerEpoch ||
        atomicsLoad(ctrl, WORD_STATE) === LaneState.OWNER_LOST
      );
    },
    open: (handle, recursive, group) => {
      const fd = requireOpenFd(handle);
      if (fd === null) throw new FilesystemError(8, "Invalid watch directory handle");
      const reply = client.invokeSync(
        VfsOpcode.WATCH_OPEN,
        recursive ? 1 : 0,
        BigInt(fd),
        BigInt(group),
        0n,
      );
      if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno));
      return Number(reply.res);
    },
    read,
    drain: (group): WatchDrainResult => {
      const reply = client.invokeSync(VfsOpcode.WATCH_DRAIN, 0, BigInt(group), 0n, 0n);
      if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno));
      const entries = JSON.parse(decoder.decode(reply.payload)) as SerializedGuestWatchEntry[];
      return { more: reply.res === 1n, entries: entries.map(drainEntry) };
    },
    armWatchKick: () => {
      atomicsStore(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED);
      return () => {
        atomicsStore(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.DISARMED);
      };
    },
    close: (id) => {
      client.invokeSync(VfsOpcode.WATCH_CLOSE, 0, BigInt(id), 0n, 0n);
    },
  };
}

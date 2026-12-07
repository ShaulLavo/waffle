import {
  FilesystemError,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
  F_RDLCK,
  F_WRLCK,
  F_UNLCK,
  type FileHandle,
  type FileLockConflict,
  type FileLockSystem,
  type RetainIntent,
} from "../../core/filesystem.js";
import { isCanonicalPath } from "../../core/path-bytes.js";
import { ExecutionUnwind } from "../../core/unwind.js";
import { VfsErrnoError } from "../errno.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { OpenFlagBit } from "../transport/lane-layout.js";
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

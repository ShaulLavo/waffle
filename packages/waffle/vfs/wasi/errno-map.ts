import type { DirectoryEntry as WasiDirectoryEntry, FileStat } from "../../core/filesystem.js";
import { encodePathBytes } from "../../core/path-bytes.js";
import { Errno } from "../errno.js";
import type { DirectoryEntry as VfsDirectoryEntry, NodeKind, PathStat } from "../types.js";

const POSIX_TO_WASI: Readonly<Record<number, number>> = {
  [Errno.EPERM]: 63,
  [Errno.ENOENT]: 44,
  [Errno.ESRCH]: 71,
  [Errno.EINTR]: 27,
  [Errno.EIO]: 29,
  [Errno.ENXIO]: 60,
  [Errno.ENOEXEC]: 45,
  [Errno.EBADF]: 8,
  [Errno.EAGAIN]: 6,
  [Errno.ENOMEM]: 48,
  [Errno.EACCES]: 2,
  [Errno.EBUSY]: 10,
  [Errno.EEXIST]: 20,
  [Errno.EXDEV]: 75,
  [Errno.ENODEV]: 43,
  [Errno.ENOTDIR]: 54,
  [Errno.EISDIR]: 31,
  [Errno.EINVAL]: 28,
  [Errno.ENFILE]: 41,
  [Errno.EMFILE]: 33,
  [Errno.ENOTTY]: 59,
  [Errno.ETXTBSY]: 74,
  [Errno.EFBIG]: 22,
  [Errno.ENOSPC]: 51,
  [Errno.EROFS]: 69,
  [Errno.EMLINK]: 34,
  [Errno.EPIPE]: 64,
  [Errno.ERANGE]: 68,
  [Errno.EDEADLK]: 16,
  [Errno.ENAMETOOLONG]: 37,
  [Errno.ENOLCK]: 46,
  [Errno.ENOTEMPTY]: 55,
  [Errno.ELOOP]: 32,
  [Errno.ENOTSOCK]: 57,
  [Errno.EPROTOTYPE]: 67,
  [Errno.ENOTSUP]: 58,
  [Errno.EADDRINUSE]: 3,
  [Errno.ECONNRESET]: 15,
  [Errno.EISCONN]: 30,
  [Errno.ENOTCONN]: 53,
  [Errno.ECONNREFUSED]: 14,
  [Errno.EALREADY]: 7,
  [Errno.ESTALE]: 72,
  [Errno.ECANCELED]: 11,
};

/** Convert a Linux POSIX errno from `VfsEngine`/`VfsGuestClient` to its WASI Preview1 errno. */
export function posixToWasiErrno(errno: number): number {
  if (errno === 0) return 0;
  return POSIX_TO_WASI[errno] ?? 29;
}

function vfsKindToWasiKind(kind: NodeKind): FileStat["kind"] {
  if (kind === "directory") return "directory";
  if (kind === "symlink") return "symlink";
  if (kind === "socket") return "socket";
  return "file";
}

export function pathStatToFileStat(stat: PathStat): FileStat {
  return {
    kind: vfsKindToWasiKind(stat.kind),
    ino: Number(stat.ino),
    nlink: Number(stat.nlink),
    size: Number(stat.size),
    atime: stat.atimeNs >= 0n ? stat.atimeNs : 0n,
    mtime: stat.mtimeNs >= 0n ? stat.mtimeNs : 0n,
    ctime: stat.ctimeNs >= 0n ? stat.ctimeNs : 0n,
    mode: stat.mode & 0o7777,
  };
}

function wasiFileTypeByte(kind: FileStat["kind"]): number {
  if (kind === "directory") return 3;
  if (kind === "symlink") return 7;
  if (kind === "socket") return 6;
  return 4;
}

interface DirentRecord {
  readonly cookie: bigint;
  readonly ino: bigint;
  readonly kind: FileStat["kind"];
  readonly nameBytes: Uint8Array;
}

/** Encode sorted directory entries after `cookie` into WASI Preview1 `fd_readdir` bytes. */
export function encodeWasiDirectoryPage(
  entries: readonly VfsDirectoryEntry[],
  cookie: bigint,
  byteLength: number,
  selfIno: bigint,
  parentIno: bigint,
): Uint8Array {
  if (byteLength <= 0) return new Uint8Array(0);
  const records: DirentRecord[] = [];
  let total = 0;
  if (cookie < 1n) {
    records.push({
      cookie: 1n,
      ino: selfIno,
      kind: "directory",
      nameBytes: new Uint8Array([46]),
    });
    total += 25;
  }
  if (cookie < 2n && total < byteLength) {
    records.push({
      cookie: 2n,
      ino: parentIno,
      kind: "directory",
      nameBytes: new Uint8Array([46, 46]),
    });
    total += 26;
  }
  const startIndex = cookie >= 3n ? Number(cookie - 2n) : 0;
  for (let i = startIndex; i < entries.length && total < byteLength; i++) {
    const entry = entries[i]!;
    records.push({
      cookie: BigInt(i + 3),
      ino: entry.ino,
      kind: vfsKindToWasiKind(entry.kind),
      nameBytes: entry.name,
    });
    total += 24 + entry.name.byteLength;
  }
  const out = new Uint8Array(Math.min(byteLength, total));
  const view = new DataView(out.buffer);
  let off = 0;
  for (const rec of records) {
    if (off >= out.byteLength) break;
    off = writeDirentRecord(out, view, off, rec);
  }
  return out;
}

function writeDirentRecord(
  out: Uint8Array,
  view: DataView,
  offset: number,
  rec: DirentRecord,
): number {
  const remaining = out.byteLength - offset;
  const headerBuf = remaining < 24 ? new Uint8Array(24) : out;
  const headerView = remaining < 24 ? new DataView(headerBuf.buffer) : view;
  const start = remaining < 24 ? 0 : offset;
  headerView.setBigUint64(start, rec.cookie, true);
  headerView.setBigUint64(start + 8, rec.ino, true);
  headerView.setUint32(start + 16, rec.nameBytes.byteLength, true);
  headerView.setUint8(start + 20, wasiFileTypeByte(rec.kind));
  if (remaining < 24) {
    out.set(headerBuf.subarray(0, remaining), offset);
    return out.byteLength;
  }
  const bodyStart = offset + 24;
  const take = Math.min(rec.nameBytes.byteLength, out.byteLength - bodyStart);
  out.set(
    take === rec.nameBytes.byteLength ? rec.nameBytes : rec.nameBytes.subarray(0, take),
    bodyStart,
  );
  return bodyStart + take;
}

export function vfsEntriesToWasi(
  entries: readonly VfsDirectoryEntry[],
  decodeName: (bytes: Uint8Array) => string,
): WasiDirectoryEntry[] {
  return entries.map((entry) => ({
    name: decodeName(entry.name),
    ino: Number(entry.ino),
    kind: vfsKindToWasiKind(entry.kind),
  }));
}

export function encodeProbePayload(paths: readonly string[]): Uint8Array {
  const encoded = paths.map((p) => encodePathBytes(p));
  let total = 2;
  for (const b of encoded) total += 2 + b.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(0, encoded.length, true);
  let off = 2;
  for (const b of encoded) {
    view.setUint16(off, b.byteLength, true);
    off += 2;
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}

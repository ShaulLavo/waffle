import type { FileStat } from "../filesystem.ts";

/** Preview 1 `filestat`: dev, ino, filetype, nlink, size and three times (docs/host-abi.md). */
export const FILESTAT_BYTES = 64;
/**
 * `runtime_fs` extended filestat: the Preview 1 record, then a flags word, the permission bits,
 * the owner uid and the owner gid (docs/host-abi.md).
 */
export const FILESTAT_EXT_BYTES = 80;
/** Extended filestat flag: the mode word carries the inode's permission bits. */
const FILESTAT_EXT_MODE = 1;
/** Extended filestat flag: the uid and gid words carry the inode's owner. */
const FILESTAT_EXT_OWNER = 2;

/**
 * Little-endian stores into guest memory. The thread guest worker passes its own captured
 * intrinsics, so this module imports nothing at runtime.
 */
export interface FilestatWriter {
  u32(pointer: number, value: number): void;
  u64(pointer: number, value: bigint): void;
}

/** A {@link FilestatWriter} over `view`. */
export function viewWriter(view: DataView): FilestatWriter {
  return {
    u32: (pointer, value) => view.setUint32(pointer, value, true),
    u64: (pointer, value) => view.setBigUint64(pointer, value, true),
  };
}

function filetype(kind: FileStat["kind"]): number {
  if (kind === "directory") return 3;
  if (kind === "symlink") return 7;
  if (kind === "socket") return 6;
  return 4;
}

/**
 * Write a Preview 1 `filestat` for `node`, or for a descriptor-only stream of `streamType` when
 * there is no inode. Padding stays zero.
 */
export function encodeFilestat(
  write: FilestatWriter,
  ptr: number,
  node: FileStat | null,
  streamType: number,
): void {
  write.u64(ptr, 0n); // dev
  write.u64(ptr + 8, BigInt(node?.ino ?? 0));
  // filetype is one byte, followed by seven padding bytes.
  write.u64(ptr + 16, BigInt(node ? filetype(node.kind) : streamType));
  write.u64(ptr + 24, BigInt(node?.nlink ?? 1));
  write.u64(ptr + 32, BigInt(node?.size ?? 0));
  write.u64(ptr + 40, node?.atime ?? 0n);
  write.u64(ptr + 48, node?.mtime ?? 0n);
  write.u64(ptr + 56, node?.ctime ?? 0n);
}

/** {@link encodeFilestat}, then the inode's mode and owner when the filesystem records them. */
export function encodeFilestatExt(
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

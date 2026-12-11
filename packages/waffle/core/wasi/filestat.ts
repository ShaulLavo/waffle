import type { FileStat } from "../filesystem.ts"
import { NodeKinds } from "../node-kinds.js"
import { FT_CHAR, FT_DIR, FT_FILE, FT_SOCKET, FT_SYMLINK, FT_UNKNOWN } from "./preview1-flags.js"

/** Preview 1 `filestat`: dev, ino, filetype, nlink, size and three times (docs/host-abi.md). */
export enum Filestat {
  Dev = 0,
  Ino = 8,
  Filetype = 16,
  Nlink = 24,
  Size = 32,
  Atim = 40,
  Mtim = 48,
  Ctim = 56,
  Bytes = 64,
}
/**
 * Little-endian stores into guest memory. The writer also converts numbers to u64, so the thread
 * guest worker can use its own captured intrinsics and this module calls no global at runtime.
 */
export interface FilestatWriter {
  u32(pointer: number, value: number): void
  u64(pointer: number, value: bigint): void
  /** Store a non-negative safe integer as a u64. */
  u64Number(pointer: number, value: number): void
}

/** A reusable {@link FilestatWriter}: {@link at} points it at the current memory per record. */
export class DataViewFilestatWriter implements FilestatWriter {
  constructor(private view: DataView<ArrayBufferLike>) {}
  at(view: DataView<ArrayBufferLike>): this {
    this.view = view
    return this
  }
  u32(pointer: number, value: number): void {
    this.view.setUint32(pointer, value, true)
  }
  u64(pointer: number, value: bigint): void {
    this.view.setBigUint64(pointer, value, true)
  }
  u64Number(pointer: number, value: number): void {
    this.view.setBigUint64(pointer, BigInt(value), true)
  }
}

/** An inode's Preview 1 filetype. Every reader of a stat asks here, the thread service included. */
export function filetype(node: FileStat): number {
  if (node.kind === NodeKinds.FIFO) return FT_UNKNOWN
  if (node.kind === NodeKinds.DIRECTORY) return FT_DIR
  if (node.kind === NodeKinds.SYMLINK) return FT_SYMLINK
  if (node.kind === NodeKinds.SOCKET) return FT_SOCKET
  if (node.rdev !== undefined) return FT_CHAR
  return FT_FILE
}

/** The inode fields a Preview 1 `filestat` carries besides its filetype. */
export type FilestatFields = Pick<
  FileStat,
  "ino" | "ino64" | "nlink" | "size" | "atime" | "mtime" | "ctime"
> & {
  /**
   * Every `FileStat` has one. Optional only for the thread lane's reply (thread/protocol.ts),
   * which carries no device number, so a thread's stat still reports 0.
   */
  readonly dev?: number
}

/**
 * Whether a record describes a FIFO: a FIFO inode, or a descriptor-only pipe, whose stream type is
 * the {@link FT_UNKNOWN} Preview 1 gives both.
 */
export function describesFifo(node: FileStat | null, streamType: number): boolean {
  return node ? node.kind === NodeKinds.FIFO : streamType === FT_UNKNOWN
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
  writeFilestat(write, ptr, node, node ? filetype(node) : streamType)
}

/**
 * Write a Preview 1 `filestat` of `type` for `node`, or for a stream with no inode. `dev` names
 * the node's filesystem, so two files are the same file only when both `dev` and `ino` match.
 */
export function writeFilestat(
  write: FilestatWriter,
  ptr: number,
  node: FilestatFields | null,
  type: number,
): void {
  write.u64Number(ptr + Filestat.Dev, node?.dev ?? 0)
  if (node?.ino64 !== undefined) write.u64(ptr + Filestat.Ino, node.ino64)
  else write.u64Number(ptr + Filestat.Ino, node?.ino ?? 0)
  // filetype is one byte, followed by seven padding bytes.
  write.u64Number(ptr + Filestat.Filetype, type)
  write.u64Number(ptr + Filestat.Nlink, node?.nlink ?? 1)
  write.u64Number(ptr + Filestat.Size, node?.size ?? 0)
  write.u64(ptr + Filestat.Atim, node?.atime ?? 0n)
  write.u64(ptr + Filestat.Mtim, node?.mtime ?? 0n)
  write.u64(ptr + Filestat.Ctim, node?.ctime ?? 0n)
}

/**
 * Fill a filestat layout for `node`, or for a descriptor-only stream of `streamType`.
 * `streamRdev` is the device number of a stream with no inode behind it.
 */
type FilestatEncoder = (
  write: FilestatWriter,
  ptr: number,
  node: FileStat | null,
  streamType: number,
  streamRdev?: bigint,
) => void

/** A filestat layout: its size in guest memory and the encoder that fills it. */
export interface FilestatRecord {
  readonly bytes: number
  readonly encode: FilestatEncoder
}

/** The Preview 1 `filestat` record. */
export const PREVIEW1_FILESTAT: FilestatRecord = { bytes: Filestat.Bytes, encode: encodeFilestat }

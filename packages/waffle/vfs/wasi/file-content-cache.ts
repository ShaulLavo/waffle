import type { VfsGuestClient } from "../transport/guest-client.js"
import { copyChunksPrefix, copySliceIntoChunks, mapErrno } from "./adapter-helpers.js"

/** Largest file whose whole contents are cached. */
const MAX_CACHED_FILE_BYTES = 64 * 1024
/** Bytes the cache holds before it drops its oldest entries. */
const MAX_FILE_CONTENT_CACHE_BYTES = 4 * 1024 * 1024

/** One cached file: its `dev:ino` key, its size, and the namespace epoch its stat was read at. */
export interface CachedFile {
  readonly key: string
  readonly size: number
  readonly epoch: number
  readonly incarnation: number | undefined
}

/**
 * Whole contents of small regular files, valid for one namespace epoch (the owner clears it when
 * the epoch moves). Bounded in bytes; the oldest entries go first.
 */
export class FileContentCache {
  private readonly entries = new Map<string, Uint8Array>()
  private bytes = 0

  /**
   * Serve a positioned read of `file` from the cache, filling it on a whole-file read at offset 0.
   * Returns `undefined` when the read has to go to the kernel.
   */
  read(
    client: VfsGuestClient,
    fd: number,
    file: CachedFile,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number | undefined {
    // Generated files such as /proc/self/comm report zero even while they have bytes to read.
    if (file.size === 0) return undefined
    if (offset >= file.size) return 0
    const cached = this.entries.get(file.key)
    if (cached && client.currentNamespaceEpoch === file.epoch) {
      return copySliceIntoChunks(cached, offset, chunks)
    }
    if (offset !== 0 || file.size > MAX_CACHED_FILE_BYTES) return undefined
    return this.readWhole(client, fd, file, chunks)
  }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }

  private readWhole(
    client: VfsGuestClient,
    fd: number,
    file: CachedFile,
    chunks: readonly Uint8Array[],
  ): number {
    let totalCap = 0
    for (const c of chunks) totalCap += c.byteLength
    let n: number
    try {
      n = client.readvSync(fd, chunks, 0n)
    } catch (err) {
      return -mapErrno(err)
    }
    // PREAD may have acquired a replacement before the first request. Its bytes belong to
    // the caller, but the inode key belongs to the handle selected by the guest.
    if (
      n === file.size &&
      totalCap >= file.size &&
      client.currentNamespaceEpoch === file.epoch &&
      file.incarnation !== undefined &&
      client.readSlot(fd)?.slotIncarnation === file.incarnation
    ) {
      this.store(file.key, copyChunksPrefix(chunks, n))
    }
    return n
  }

  private store(key: string, bytes: Uint8Array): void {
    const prev = this.entries.get(key)
    if (prev) {
      this.bytes -= prev.byteLength
      this.entries.delete(key)
    }
    while (this.bytes + bytes.byteLength > MAX_FILE_CONTENT_CACHE_BYTES && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.bytes -= this.entries.get(oldestKey)!.byteLength
      this.entries.delete(oldestKey)
    }
    this.entries.set(key, bytes)
    this.bytes += bytes.byteLength
  }
}

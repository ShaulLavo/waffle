import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { InodeId } from "../types.js"
import { isRecordIdle, type HostRecord } from "./records.js"

/**
 * The mount's records by inode number, least recently used first. Records nothing holds are
 * dropped past `maxUnpinned`. A record is held by a `retainOpen`, a call in flight on its
 * directory, a read handle or a child record, so a parent outlives its children and an evicted
 * directory can always be reopened from its parent. A dropped record made again keeps its number.
 */
export class RecordTable {
  private readonly records = new Map<InodeId, HostRecord>()

  constructor(
    private readonly maxUnpinned: number,
    private readonly onDrop: (record: HostRecord) => void,
  ) {}

  get size(): number {
    return this.records.size
  }

  values(): IterableIterator<HostRecord> {
    return this.records.values()
  }

  /** The record for `ino`, marked as just used. */
  get(ino: InodeId): HostRecord | undefined {
    const record = this.records.get(ino)
    if (!record) return undefined
    this.records.delete(ino)
    this.records.set(ino, record)
    return record
  }

  /** The record for `ino`; one the driver no longer knows reads as removed, so the VFS walks again. */
  require(ino: InodeId): HostRecord {
    const record = this.get(ino)
    if (!record) throw new VfsErrnoError(Errno.ENOENT, "The host inode is no longer known")
    return record
  }

  add(record: HostRecord): void {
    this.records.set(record.ino, record)
    this.trim()
  }

  /**
   * Record that `parent` names `record` as `name`. A file keeps every name it is found by; a
   * directory has one parent, so a directory found under a new name moves there.
   */
  link(record: HostRecord, parent: HostRecord, name: Uint8Array): void {
    const known = record.links.some(
      (link) => link.parent === parent.ino && bytesEqual(link.name, name),
    )
    if (known) return
    if (record.directory) this.unlinkAll(record)
    record.links.push({ parent: parent.ino, name: new Uint8Array(name) })
    parent.children++
  }

  /** Drop idle records, oldest first, until at most `maxUnpinned` remain or none is idle. */
  trim(): void {
    let excess = this.records.size - this.maxUnpinned
    if (excess <= 0) return
    for (const record of this.records.values()) {
      if (excess <= 0) return
      if (!isRecordIdle(record)) continue
      this.drop(record)
      excess--
    }
  }

  private drop(record: HostRecord): void {
    this.records.delete(record.ino)
    this.unlinkAll(record)
    this.onDrop(record)
  }

  private unlinkAll(record: HostRecord): void {
    for (const link of record.links.splice(0)) {
      const parent = this.records.get(link.parent)
      if (parent) parent.children--
    }
  }
}

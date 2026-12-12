import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { InodeId, ParentLink } from "../types.js"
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

  /**
   * Add a new record. Room is made first, so the record a lookup is about to return is never the
   * one dropped: past the cap with every older record pinned, the table grows instead.
   */
  add(record: HostRecord): void {
    this.trimTo(this.maxUnpinned - 1)
    this.records.set(record.ino, record)
  }

  /**
   * Whether `ino` is `dir` or one of its recorded ancestors. The walk follows each directory's
   * single parent link and takes at most one step per record, so it ends even on a broken chain.
   * It reads the map directly, so it leaves the recently-used order alone.
   */
  isAncestorOrSelf(ino: InodeId, dir: HostRecord): boolean {
    let current: HostRecord | undefined = dir
    for (let steps = 0; current && steps <= this.records.size; steps++) {
      if (current.ino === ino) return true
      const link: ParentLink | undefined = current.links[0]
      current = link && this.records.get(link.parent)
    }
    return false
  }

  /**
   * Record that `parent` names `record` as `name`. A file keeps every name it is found by; a
   * directory has one parent, so a directory found under a new name moves there, unless the move
   * would make it its own ancestor: a host process moved directories the table still links the
   * old way, and a walk from the root finds them where they are now. Until then, a guest whose
   * cwd is inside a subtree the host moved below one of its own descendants sees `ELOOP` for
   * that lookup; it clears once the guest enters the subtree from the root again.
   */
  link(record: HostRecord, parent: HostRecord, name: Uint8Array): void {
    const known = record.links.some(
      (link) => link.parent === parent.ino && bytesEqual(link.name, name),
    )
    if (known) return
    if (record.directory && this.isAncestorOrSelf(record.ino, parent)) {
      throw new VfsErrnoError(Errno.ELOOP, "The host directory moved below itself")
    }
    if (record.directory) this.unlinkAll(record)
    record.links.push({ parent: parent.ino, name: new Uint8Array(name) })
    parent.children++
  }

  /** Record that `parent` no longer names `record` as `name`. */
  unlink(record: HostRecord, parent: HostRecord, name: Uint8Array): void {
    const index = record.links.findIndex(
      (link) => link.parent === parent.ino && bytesEqual(link.name, name),
    )
    if (index < 0) return
    record.links.splice(index, 1)
    parent.children--
  }

  /** Drop idle records, oldest first, until at most `maxUnpinned` remain or none is idle. */
  trim(): void {
    this.trimTo(this.maxUnpinned)
  }

  private trimTo(limit: number): void {
    let excess = this.records.size - limit
    if (excess <= 0) return
    for (const record of this.records.values()) {
      if (excess <= 0) return
      if (!isRecordIdle(record)) continue
      this.drop(record)
      excess--
    }
  }

  /**
   * Drop `record` now: the host reused its inode number for another kind of object, so the
   * inode it described is gone.
   */
  forget(record: HostRecord): void {
    this.drop(record)
  }

  /**
   * Detach `record`, still in use, from its names: the host reused its number for another object
   * while a guest held it. It keeps its number, so that guest's calls on it fail as removed, and
   * `trim` drops it, closing its handles, once nothing holds it.
   */
  retire(record: HostRecord): void {
    this.unlinkAll(record)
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

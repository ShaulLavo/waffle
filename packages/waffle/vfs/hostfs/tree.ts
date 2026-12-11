import { NodeKinds } from "../../core/node-kinds.js"
import { allocateDeviceId } from "../device-ids.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  type InodeId,
  type InodeRecord,
  type VolumeId,
} from "../types.js"
import { DataHandles } from "./data-handles.js"
import { changedOnHost, hostCall, isErrno } from "./errors.js"
import { isAllowedFsType } from "./fs-types.js"
import { HeldDirectories } from "./held-dirs.js"
import type {
  DataHandle,
  DataMode,
  HostCalls,
  HostHandle,
  HostStat,
  PathHandle,
} from "./host-calls.js"
import { InodeNumbers } from "./inode-numbers.js"
import { MountLifetime } from "./lifetime.js"
import {
  HostCallLimit,
  ListingBudget,
  snapshotListing,
  type ListedEntry,
  type Snapshot,
} from "./listing.js"
import { toHostName, type HostName } from "./names.js"
import { RecordTable } from "./record-table.js"
import {
  VersionClock,
  createRecord,
  holdsHostDescriptor,
  hostKind,
  isRecordIdle,
  sameHostInode,
  toInodeRecord,
  type HostRecord,
  type OwnerMap,
} from "./records.js"

/** Held directory handles nothing pins, kept open for reuse. */
const MAX_UNPINNED_DIR_HANDLES = 256
/** Records nothing pins, kept for reuse. */
const MAX_UNPINNED_RECORDS = 4096
/** Host descriptors one mount may hold at once. */
const MAX_HOST_DESCRIPTORS = 512
/** Entries one mount's listings may buffer at once, about 150 MB of names and numbers. */
const MAX_LISTING_ENTRIES = 1_048_576
/** The mount's concurrent listing calls: half of libuv's default pool of four threads. */
const LISTING_CALL_CONCURRENCY = 2

export interface TreeOptions {
  /** The guest ids the Node process's own host ids show as. Defaults to 1000/1000. */
  readonly owner?: { readonly uid: number; readonly gid: number }
  /** Enter host mounts below the root whose type is allowed, instead of showing them empty. */
  readonly crossMounts?: boolean
  readonly maxUnpinnedDirHandles?: number
  readonly maxUnpinnedRecords?: number
  readonly maxHostDescriptors?: number
  readonly maxListingEntries?: number
  readonly volumeId?: VolumeId
  readonly devId?: bigint
}

/** The mount root, opened and checked. */
export interface MountedRoot {
  readonly handle: PathHandle
  readonly stat: HostStat
  readonly mountId: bigint
  readonly fsType: bigint
}

/** What a child's descriptor shows: its stat and its host mount. */
interface Identity {
  readonly stat: HostStat
  readonly mountId: bigint
  readonly fsType: bigint
  readonly crossed: boolean
  readonly foreign: boolean
}

/** An identity with the guest number the mount gives it when it is placed. */
interface NumberedIdentity extends Identity {
  readonly ino: InodeId
}

function nameKey(name: Uint8Array): string {
  return Buffer.from(name.buffer, name.byteOffset, name.byteLength).toString("hex")
}

let nextHostVolume = 1

/**
 * One mount's view of its host directory: the records it knows, the handles it holds, and the
 * calls that find an inode by name. Every way to an inode goes through a handle the tree holds
 * and is checked against the inode looked up.
 */
export class HostTree {
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId
  readonly clock = new VersionClock()
  readonly records: RecordTable
  readonly held: HeldDirectories
  readonly data: DataHandles
  /** Gates every call; `release` waits for the running ones before anything closes. */
  readonly lifetime = new MountLifetime()
  readonly listingBudget: ListingBudget

  private readonly listingCalls = new HostCallLimit(LISTING_CALL_CONCURRENCY)
  private readonly incarnation = globalThis.crypto.randomUUID()
  private readonly numbers: InodeNumbers
  private readonly owners: OwnerMap
  private readonly crossMounts: boolean

  constructor(
    readonly calls: HostCalls,
    root: MountedRoot,
    options: TreeOptions,
  ) {
    this.volumeId = options.volumeId ?? `host-${nextHostVolume++}`
    this.devId = options.devId ?? allocateDeviceId()
    this.crossMounts = options.crossMounts === true
    this.listingBudget = new ListingBudget(options.maxListingEntries ?? MAX_LISTING_ENTRIES)
    this.owners = {
      owner: options.owner ?? { uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID },
      process: calls.processIds,
    }
    this.numbers = new InodeNumbers(root.stat.dev)
    this.held = new HeldDirectories(
      calls,
      {
        maxUnpinnedHandles: options.maxUnpinnedDirHandles ?? MAX_UNPINNED_DIR_HANDLES,
        maxDescriptors: options.maxHostDescriptors ?? MAX_HOST_DESCRIPTORS,
      },
      (record) => this.reopenDirectory(record),
    )
    this.records = new RecordTable(options.maxUnpinnedRecords ?? MAX_UNPINNED_RECORDS, (record) =>
      this.held.drop(record),
    )
    this.data = new DataHandles(
      this.held,
      {
        byName: (record, mode) => this.openDataByName(record, mode),
        reopen: (record, through, mode) => this.reopenData(record, through, mode),
      },
      () => this.records.trim(),
    )
    const rootRecord = createRecord(
      {
        ino: this.numbers.number(root.stat.dev, root.stat.ino),
        stat: root.stat,
        mountId: root.mountId,
        fsType: root.fsType,
        foreign: false,
      },
      this.clock,
    )
    // The tree's own pin: the root is never dropped and its handle never closes before release.
    rootRecord.retains++
    this.held.holdRoot(rootRecord, root.handle)
    this.records.add(rootRecord)
    this.rootInode = rootRecord.ino
  }

  /** The directory record for `ino`. */
  requireDirectory(ino: InodeId): HostRecord {
    const record = this.records.require(ino)
    if (record.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    }
    return record
  }

  view(record: HostRecord): InodeRecord {
    return toInodeRecord(record, {
      devId: this.devId,
      fileIdentity: this.fileIdentity(record),
      owners: this.owners,
    })
  }

  fileIdentity(record: HostRecord): string {
    return `${this.volumeId}:${this.incarnation}:${record.hostDev}:${record.hostIno}`
  }

  /** The version of the entry `name` in `dir` naming `record`; it moves when the name does. */
  entryVersion(dir: HostRecord, record: HostRecord, name: Uint8Array): string {
    return `${dir.ino}:${record.ino}:${nameKey(name)}`
  }

  /** The record `name` in `dir` names now, or undefined when nothing is there. */
  lookup(dir: HostRecord, name: HostName): Promise<HostRecord | undefined> {
    if (dir.foreign) return Promise.resolve(undefined)
    return this.held.use([dir], ([handle]) => this.lookupChild(dir, handle!, name))
  }

  /**
   * Open `name` below `dir` without following it, and make or refresh its record. The handle
   * names exactly the object looked up, whatever a host process renames meanwhile; its kind and
   * host mount come from the handle, never from a second look at the name.
   */
  private async lookupChild(
    dir: HostRecord,
    dirHandle: PathHandle,
    name: HostName,
  ): Promise<HostRecord | undefined> {
    let handle: PathHandle
    try {
      handle = await this.held.open(() => this.calls.openPath(dirHandle, name))
    } catch (error) {
      if (isErrno(error, Errno.ENOENT)) return undefined
      throw error
    }
    return this.adoptChild(dir, name, handle)
  }

  /**
   * Run `commit`, which makes the entry `name` in `dir`, and adopt what it made. The handle that
   * observes the entry is budgeted before `commit` runs; none is opened when it makes nothing.
   */
  async adoptAfter(
    dir: HostRecord,
    dirHandle: PathHandle,
    name: HostName,
    commit: () => Promise<boolean>,
  ): Promise<HostRecord | undefined> {
    const handle = await this.held.openAfter(commit, () => this.calls.openPath(dirHandle, name))
    return handle && this.adoptChild(dir, name, handle)
  }

  /**
   * Make or refresh the record of the object `handle` names, the entry `name` in `dir`. A
   * directory keeps the handle; anything else closes it.
   */
  private async adoptChild(
    dir: HostRecord,
    name: HostName,
    handle: PathHandle,
  ): Promise<HostRecord> {
    let kept = false
    try {
      const record = this.place(dir, name, await this.identify(dir, handle))
      kept = this.isHoldable(record) && this.held.adopt(record, handle)
      return record
    } finally {
      if (!kept) await this.held.close(handle)
    }
  }

  /**
   * The record of the object `found` describes, the entry `name` in `dir`: numbered, chosen and
   * published without yielding, so lookups racing a host replacement all get one record and one
   * number for the new object.
   */
  place(dir: HostRecord, name: HostName, found: Identity): HostRecord {
    const { record, created } = this.recordFor(dir, found)
    // Linked before it joins the table, so the table never drops it with its parent unpinned.
    this.records.link(record, dir, name)
    if (created) this.records.add(record)
    return record
  }

  /**
   * Whether a lookup's handle may stay with `record`: a directory, not an uncrossed mount
   * point. The record is always the table's, since `add` makes room before it inserts.
   */
  private isHoldable(record: HostRecord): boolean {
    return !record.foreign && record.directory !== undefined
  }

  /** What `handle`, a child of `dir`, names: its stat and its host mount. */
  async identify(dir: HostRecord, handle: HostHandle): Promise<Identity> {
    const stat = await hostCall(this.calls.fstat(handle))
    const mountId = await hostCall(this.calls.mountId(handle))
    const crossed = mountId !== dir.mountId
    const fsType = crossed ? await hostCall(this.calls.statfsType(handle)) : dir.fsType
    const foreign = crossed && !(this.crossMounts && isAllowedFsType(fsType))
    return { stat, mountId, fsType, crossed, foreign }
  }

  /** The guest number of the object `found` describes, as of now. */
  private numberOf(found: Identity): InodeId {
    const { stat } = found
    if (found.foreign) return this.numbers.foreign(found.mountId, stat.dev, stat.ino)
    return this.numbers.number(stat.dev, stat.ino)
  }

  /** The record of the object `found` describes, a child of `dir`, after the mount checks. */
  private recordFor(
    dir: HostRecord,
    identity: Identity,
  ): { readonly record: HostRecord; readonly created: boolean } {
    const found = { ...identity, ino: this.numberOf(identity) }
    if (found.foreign && hostKind(found.stat.mode) !== NodeKinds.DIRECTORY) {
      // A file bound from another host mount is never opened or shown.
      throw new VfsErrnoError(Errno.EACCES, "The entry is on another host mount")
    }
    if (found.crossed && this.records.isAncestorOrSelf(found.ino, dir)) {
      // The mount root or a directory above this one, seen again through a host bind mount.
      throw new VfsErrnoError(Errno.EACCES, "The entry is an ancestor on another host mount")
    }
    const known = this.records.get(found.ino)
    if (!known) return { record: createRecord(found, this.clock), created: true }
    // While the driver holds a descriptor on the known object, its number names no other one. A
    // foreign record is an empty stand-in for whatever its mount point holds.
    if (sameHostInode(known, found.stat) || holdsHostDescriptor(known) || found.foreign) {
      this.clock.observe(known, found.stat)
      return { record: known, created: false }
    }
    return { record: this.replacement(known, found), created: true }
  }

  /**
   * A record for the new object at a number whose previous object `known` described. An idle
   * record goes. One a guest still holds is retired, as gVisor's gofer keeps a still-referenced
   * inode when the host recycles its number, and the new object takes a number of its own.
   */
  private replacement(known: HostRecord, found: NumberedIdentity): HostRecord {
    if (isRecordIdle(known)) {
      this.records.forget(known)
      return createRecord(found, this.clock)
    }
    this.records.retire(known)
    const ino = this.numbers.renumber(found.stat.dev, found.stat.ino)
    return createRecord({ ...found, ino }, this.clock)
  }

  /** `record`'s current host stat, from its own handle when it has one. */
  statRecord(record: HostRecord): Promise<HostStat> {
    const fstat = (handle: HostHandle) => hostCall(this.calls.fstat(handle))
    return this.data.withOpen(record, fstat, () => {
      if (record.directory && !record.foreign) {
        return this.held.use([record], ([handle]) => fstat(handle!))
      }
      return this.byLink(record, async (dir, name) => {
        const stat = await hostCall(this.calls.lstat(dir, name))
        return sameHostInode(record, stat) ? stat : undefined
      })
    })
  }

  /** `record`'s stat now, recorded; its versions move if the host changed it. */
  async refresh(record: HostRecord): Promise<HostStat> {
    const stat = await this.statRecord(record)
    this.clock.observe(record, stat)
    return stat
  }

  /**
   * Run `fn` on a handle naming exactly `record`: a data handle it has open, its held directory
   * handle, or an `O_PATH` handle opened by one of its names and checked.
   */
  withHandle<T>(record: HostRecord, fn: (handle: HostHandle) => Promise<T>): Promise<T> {
    return this.data.withOpen(record, fn, () => {
      if (record.directory && !record.foreign) {
        return this.held.use([record], ([handle]) => fn(handle!))
      }
      return this.withPathHandle(record, fn)
    })
  }

  /**
   * Run `fn` on each name `record` is known by, in its parent's held directory, until one
   * returns a result. A name that is gone or now names another inode is skipped; with none left,
   * the inode reads as removed.
   */
  async byLink<T>(
    record: HostRecord,
    fn: (dir: PathHandle, name: HostName, parent: HostRecord) => Promise<T | undefined>,
  ): Promise<T> {
    for (const link of record.links.slice()) {
      const parent = this.records.get(link.parent)
      if (!parent) continue
      const name = toHostName(link.name)
      const result = await this.held
        .use([parent], ([dir]) => fn(dir!, name, parent))
        .catch((error: unknown) => {
          if (isErrno(error, Errno.ENOENT)) return undefined
          throw error
        })
      if (result !== undefined) return result
    }
    throw changedOnHost()
  }

  /** Whether `handle` names `record`'s inode, on its host mount. Closes `handle` on a failure. */
  async isSameObject(record: HostRecord, handle: HostHandle): Promise<boolean> {
    try {
      const stat = await hostCall(this.calls.fstat(handle))
      if (!sameHostInode(record, stat)) return false
      return (await hostCall(this.calls.mountId(handle))) === record.mountId
    } catch (error) {
      await this.held.close(handle)
      throw error
    }
  }

  /** A sorted snapshot of `dir`'s entries, charged to the mount's listing budget. */
  list(dir: HostRecord): Promise<Snapshot> {
    return this.held.use([dir], ([handle]) =>
      snapshotListing(
        {
          names: (onName) => this.readNames(handle!, onName),
          describe: (name) => this.describeEntry(dir, handle!, name),
        },
        this.listingBudget,
      ),
    )
  }

  /**
   * Refuse new calls, wait for the running ones, then close every descriptor. A descriptor stays
   * open while any call may still name it, so its number is never reused under a call.
   */
  async release(): Promise<void> {
    await this.lifetime.release()
    await this.data.closeAll(this.records.values())
    await this.held.closeAll(this.records.values())
  }

  /** Read `dir`'s names under the listing cap, stopping at the next name once released. */
  private readNames(dir: PathHandle, onName: (name: Uint8Array) => void): Promise<void> {
    const live = (name: Uint8Array) => {
      this.lifetime.assertLive()
      onName(name)
    }
    return this.listingCall(() => this.held.transient(() => this.calls.readdir(dir, live)))
  }

  /**
   * An entry's kind and number as `lookup` reports them. A directory may be a host mount point,
   * which `lstat` cannot tell, so it is opened and numbered the way a lookup numbers it.
   */
  private async describeEntry(
    dir: HostRecord,
    dirHandle: PathHandle,
    name: HostName,
  ): Promise<ListedEntry> {
    const stat = await this.listingCall(() => hostCall(this.calls.lstat(dirHandle, name)))
    const kind = hostKind(stat.mode)
    if (kind !== NodeKinds.DIRECTORY) return { kind, ino: this.numbers.number(stat.dev, stat.ino) }
    const ino = await this.listingCall(() => this.directoryNumber(dir, dirHandle, name))
    return { kind, ino }
  }

  /**
   * One host call of a listing, under the mount-wide cap. A released mount fails it `EIO`, so a
   * listing running at release stops at its next call instead of reading every remaining entry.
   */
  private listingCall<T>(call: () => Promise<T>): Promise<T> {
    return this.listingCalls.run(async () => {
      this.lifetime.assertLive()
      return call()
    })
  }

  private async directoryNumber(
    dir: HostRecord,
    dirHandle: PathHandle,
    name: HostName,
  ): Promise<InodeId> {
    const handle = await this.held.open(() => this.calls.openPath(dirHandle, name))
    try {
      return this.numberOf(await this.identify(dir, handle))
    } finally {
      await this.held.close(handle)
    }
  }

  private async withPathHandle<T>(
    record: HostRecord,
    fn: (handle: HostHandle) => Promise<T>,
  ): Promise<T> {
    const handle = await this.openChecked(record)
    try {
      return await fn(handle)
    } finally {
      await this.held.close(handle)
    }
  }

  /**
   * An `O_PATH` handle on `record`, opened by one of its names and checked to be the inode looked
   * up, on its host mount. An `O_PATH` open opens nothing, whatever a host process swapped in.
   */
  private openChecked(record: HostRecord): Promise<PathHandle> {
    return this.byLink(record, async (dir, name) => {
      const handle = await this.held.open(() => this.calls.openPath(dir, name))
      if (await this.isSameObject(record, handle)) return handle
      await this.held.close(handle)
      return undefined
    })
  }

  /** Open an evicted directory again from its parent; a changed identity or mount reads as gone. */
  private reopenDirectory(record: HostRecord): Promise<PathHandle> {
    return this.openChecked(record)
  }

  /**
   * Open the file through a checked `O_PATH` handle's magic link, never by name: the identity
   * check proves the object is the regular file looked up before anything opens it.
   */
  private async openDataByName(record: HostRecord, mode: DataMode): Promise<DataHandle> {
    const path = await this.openChecked(record)
    try {
      return await this.held.open(() => this.calls.reopenData(path, mode))
    } finally {
      await this.held.close(path)
    }
  }

  private async reopenData(
    record: HostRecord,
    through: DataHandle,
    mode: DataMode,
  ): Promise<DataHandle> {
    const handle = await this.held.open(() => this.calls.reopenData(through, mode))
    if (await this.isSameObject(record, handle)) return handle
    await this.held.close(handle)
    throw changedOnHost()
  }
}

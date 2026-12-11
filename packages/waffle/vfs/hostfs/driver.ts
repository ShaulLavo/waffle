import { NodeKinds } from "../../core/node-kinds.js"
import { RetainedDirCursorTable } from "../bytes.js"
import { allocateDeviceId } from "../device-ids.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import {
  BLOCK_SIZE,
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  DriverKind,
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DescriptionAccess,
  type DirectoryCursor,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type SyncResult,
  type VolumeId,
} from "../types.js"
import { hostCall, toVfsError } from "./errors.js"
import { FsMagic, formatFsType, hasCleanCtime, isAllowedFsType } from "./fs-types.js"
import { HeldDirectories } from "./held-dirs.js"
import { MountLifetime } from "./lifetime.js"
import {
  nodeHostCalls,
  type DataHandle,
  type HostCalls,
  type HostHandle,
  type HostStat,
  type PathHandle,
  type ProcPath,
} from "./host-calls.js"
import { InodeNumbers } from "./inode-numbers.js"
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
  contentTuple,
  createRecord,
  hostKind,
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
/** The driver's concurrent listing calls: half of libuv's default pool of four threads. */
const LISTING_CALL_CONCURRENCY = 2
/** git's racy-entry window: a file changed this close to a capture may change again unseen. */
const RACY_WINDOW_NS = 2_000_000_000n

const PROC_PATHS: readonly ProcPath[] = ["/proc", "/proc/self/fd"]
const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)

export interface HostDirectoryOptions {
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
  /** The host calls. Production uses `node:fs`; tests wrap it. */
  readonly calls?: HostCalls
}

interface MountedRoot {
  readonly handle: PathHandle
  readonly stat: HostStat
  readonly mountId: bigint
  readonly fsType: bigint
}

/** What a child's descriptor shows: its stat, its host mount and the number the mount gives it. */
interface Identity {
  readonly stat: HostStat
  readonly mountId: bigint
  readonly fsType: bigint
  readonly crossed: boolean
  readonly foreign: boolean
  readonly ino: InodeId
}

const NO_ENTRIES: Snapshot = { entries: [], charged: 0 }

interface PinnedRevision {
  readonly record: HostRecord
  readonly handle: DataHandle
  readonly tuple: string
}

function changedOnHost(): VfsErrnoError {
  // Reported as removed, so the VFS walks the path again and finds what is there now.
  return new VfsErrnoError(Errno.ENOENT, "The host entry changed")
}

function staleRevision(): VfsErrnoError {
  return new VfsErrnoError(Errno.ESTALE, "The file changed since the revision was captured")
}

function isErrno(error: unknown, errno: number): boolean {
  return isVfsErrnoError(error) && error.errno === errno
}

/** The error a data open of a `kind` that is not a regular file fails with. */
function notReadable(kind: HostRecord["kind"]): VfsErrnoError {
  if (kind === NodeKinds.DIRECTORY) return new VfsErrnoError(Errno.EISDIR, "Is a directory")
  if (kind === NodeKinds.SYMLINK) return new VfsErrnoError(Errno.ELOOP, "Is a symbolic link")
  // FIFOs, sockets and devices on the host are listed and never opened.
  return new VfsErrnoError(Errno.ENXIO, "Host special files cannot be opened")
}

async function verifyProc(calls: HostCalls): Promise<void> {
  for (const path of PROC_PATHS) {
    const type = await hostCall(calls.statfsProc(path))
    if (type !== FsMagic.PROC) {
      throw new VfsErrnoError(Errno.ENOTSUP, `${path} is not procfs (type ${formatFsType(type)})`)
    }
  }
}

async function inspectRoot(calls: HostCalls, handle: PathHandle): Promise<MountedRoot> {
  const stat = await calls.fstat(handle)
  const magic = await calls.statMagic(handle)
  if (magic.dev !== stat.dev || magic.ino !== stat.ino) {
    throw new VfsErrnoError(Errno.ENOTSUP, "/proc/self/fd does not show this process's files")
  }
  const fsType = await calls.statfsType(handle)
  if (!isAllowedFsType(fsType)) {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      `Host mounts do not allow a filesystem of type ${formatFsType(fsType)}`,
    )
  }
  return { handle, stat, fsType, mountId: await calls.mountId(handle) }
}

async function readFully(
  calls: HostCalls,
  handle: DataHandle,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  let filled = 0
  while (filled < into.byteLength) {
    const count = await hostCall(calls.read(handle, into.subarray(filled), offset + BigInt(filled)))
    if (count === 0) break
    filled += count
  }
  return filled
}

let nextHostVolume = 1

/**
 * A host directory as a read-only filesystem, on Linux. Every host call names one validated
 * component below a directory handle the driver holds, so resolution never leaves the root, and
 * every descriptor's host mount is checked.
 */
export class HostDirectoryDriver implements FilesystemDriver {
  readonly kind = DriverKind.HOST
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId
  readonly readOnlyDriver = true

  private readonly incarnation = globalThis.crypto.randomUUID()
  private readonly numbers: InodeNumbers
  private readonly clock = new VersionClock()
  private readonly records: RecordTable
  private readonly held: HeldDirectories
  private readonly cursors = new RetainedDirCursorTable()
  private readonly revisions = new Map<bigint, PinnedRevision>()
  private readonly owners: OwnerMap
  private readonly crossMounts: boolean
  private readonly lifetime = new MountLifetime()
  private readonly listingCalls = new HostCallLimit(LISTING_CALL_CONCURRENCY)
  private readonly listingBudget: ListingBudget
  private releasing: Promise<void> | undefined
  private nextRevisionToken = 1n

  private constructor(
    private readonly calls: HostCalls,
    root: MountedRoot,
    options: HostDirectoryOptions,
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
    // The driver's own pin: the root is never dropped and its handle never closes before release.
    rootRecord.retains++
    this.held.holdRoot(rootRecord, root.handle)
    this.records.add(rootRecord)
    this.rootInode = rootRecord.ino
  }

  /**
   * Mount `hostPath`. Fails `ENOTSUP` off Linux, when `/proc` is not this process's procfs, or
   * when the directory is on a filesystem type host mounts do not allow.
   */
  static async open(
    hostPath: string,
    options: HostDirectoryOptions = {},
  ): Promise<HostDirectoryDriver> {
    const calls = options.calls ?? nodeHostCalls
    if (calls.platform !== "linux") {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        `Host directory mounts need Linux; this runtime runs on ${calls.platform}`,
      )
    }
    if (!hostPath.startsWith("/")) {
      throw new VfsErrnoError(Errno.EINVAL, "A host directory path must be absolute")
    }
    await verifyProc(calls)
    const realPath = await hostCall(calls.realpath(hostPath))
    const handle = await hostCall(calls.openRoot(realPath))
    try {
      return new HostDirectoryDriver(calls, await inspectRoot(calls, handle), options)
    } catch (error) {
      await calls.close(handle).catch(() => undefined)
      throw toVfsError(error)
    }
  }

  /** Host descriptors the mount holds once the closes it has started finish. */
  hostDescriptorCount(): Promise<number> {
    return this.held.settledDescriptorCount()
  }

  lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    return this.lifetime.run(async () => {
      const dir = this.records.require(directory)
      if (dir.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
      }
      if (dir.foreign) return undefined
      const hostName = toHostName(name)
      const record = await this.held.use([dir], ([handle]) =>
        this.lookupChild(dir, handle!, hostName),
      )
      if (!record) return undefined
      return {
        inode: this.view(record),
        entryVersion: `${dir.dirRevision}:${record.ino}:${record.contentVersion}`,
      }
    })
  }

  getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.lifetime.run(async () => {
      const record = this.records.require(inode)
      this.clock.observe(record, await this.statRecord(record))
      return this.view(record)
    })
  }

  readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    return this.lifetime.run(async () => {
      const record = this.records.require(inode)
      if (record.kind !== NodeKinds.SYMLINK) {
        throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
      }
      const target = await this.byLink(record, (dir, name) => this.readlinkAt(record, dir, name))
      return { target: new Uint8Array(target), magicLink: false }
    })
  }

  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    return this.lifetime.run(async () => {
      const pinned = this.revisions.get(revision.revisionToken)
      if (!pinned || pinned.record.ino !== revision.inode) {
        throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active")
      }
      if (startPage < 0n || pageCount < 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid page range")
      }
      await this.checkRevision(pinned)
      const bytes = new Uint8Array(pageCount * BLOCK_SIZE)
      await readFully(this.calls, pinned.handle, bytes, startPage * BLOCK_SIZE_BIG)
      await this.checkRevision(pinned)
      return Array.from({ length: pageCount }, (_, page) =>
        bytes.subarray(page * BLOCK_SIZE, (page + 1) * BLOCK_SIZE),
      )
    })
  }

  readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    return this.lifetime.run(async () => {
      if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset")
      const record = this.records.require(inode)
      const handle = await this.acquireRead(record)
      try {
        return await readFully(this.calls, handle, into, offset)
      } finally {
        this.releaseRead(record)
      }
    })
  }

  readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    return this.lifetime.run(async () => {
      const record = this.records.require(inode)
      if (record.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
      }
      if (cursor.handleId !== undefined) {
        // A live cursor pages from its snapshot; the table refuses one it no longer has.
        return this.cursors.readPage(inode, cursor, limit, () => {
          throw new VfsErrnoError(Errno.EBADF, "Directory cursor is no longer active")
        })
      }
      const snapshot = record.foreign ? NO_ENTRIES : await this.listDirectory(record)
      return this.pageSnapshot(inode, cursor, limit, snapshot)
    })
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.cursors.close(cursor)
  }

  async apply(_context: CallerContext, _transaction: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "The host directory is mounted read-only")
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return this.lifetime.run(async () => {
      const record = this.records.require(inode)
      const handle = await this.acquireRead(record)
      try {
        return await this.pinRevision(record, handle)
      } catch (error) {
        this.releaseRead(record)
        throw error
      }
    })
  }

  releaseRevision(revision: ContentRoot): void {
    const pinned = this.revisions.get(revision.revisionToken)
    if (!pinned) return
    this.revisions.delete(revision.revisionToken)
    this.releaseRead(pinned.record)
  }

  /**
   * A read description shares the file's one read handle. Directories need nothing more than the
   * `retainOpen` every description takes, and a search-only open opens nothing.
   */
  openDescription(
    _context: CallerContext,
    inode: InodeId,
    access: DescriptionAccess,
  ): Promise<void> {
    return this.lifetime.run(async () => {
      if (access.write || access.append) {
        throw new VfsErrnoError(Errno.EROFS, "The host directory is mounted read-only")
      }
      const record = this.records.require(inode)
      if (!access.read || record.kind === NodeKinds.DIRECTORY) return
      await this.acquireRead(record)
    })
  }

  closeDescription(inode: InodeId, access: DescriptionAccess): void {
    if (!access.read || access.write || access.append) return
    const record = this.records.get(inode)
    if (!record || record.kind === NodeKinds.DIRECTORY) return
    this.releaseRead(record)
  }

  retainOpen(inode: InodeId): void {
    this.retain(this.records.require(inode))
  }

  tryRetainOpen(inode: InodeId): boolean {
    const record = this.records.get(inode)
    if (!record) return false
    this.retain(record)
    return true
  }

  releaseOpen(inode: InodeId): void {
    const record = this.records.get(inode)
    if (!record || record.retains === 0) return
    record.retains--
    this.held.pinChanged(record)
    this.records.trim()
  }

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    const record = this.records.get(inode)
    if (!record || record.kind !== NodeKinds.DIRECTORY) return undefined
    const link = record.links[0]
    return link && { parent: link.parent, name: new Uint8Array(link.name) }
  }

  async getParentLinks(
    inode: InodeId,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const links = this.records.get(inode)?.links ?? []
    return {
      links: links.slice(0, limit).map((link) => ({ ...link, name: new Uint8Array(link.name) })),
      truncated: links.length > limit,
    }
  }

  /**
   * Refuse new calls, wait for the running ones, then close every descriptor. A descriptor stays
   * open while any call may still name it, so its number is never reused under a call.
   */
  release(): Promise<void> {
    this.releasing ??= this.closeEverything()
    return this.releasing
  }

  private async closeEverything(): Promise<void> {
    await this.lifetime.release()
    this.cursors.clear()
    const reads: Promise<void>[] = []
    for (const record of this.records.values()) {
      const shared = record.read
      record.read = undefined
      if (shared)
        reads.push(
          shared.opened.then(
            (handle) => this.held.close(handle),
            () => {},
          ),
        )
    }
    this.revisions.clear()
    await Promise.all(reads)
    await this.held.closeAll(this.records.values())
  }

  private retain(record: HostRecord): void {
    record.retains++
    this.held.pinChanged(record)
  }

  private view(record: HostRecord): InodeRecord {
    return toInodeRecord(record, {
      devId: this.devId,
      fileIdentity: this.fileIdentity(record),
      owners: this.owners,
    })
  }

  private fileIdentity(record: HostRecord): string {
    return `${this.volumeId}:${this.incarnation}:${record.hostDev}:${record.hostIno}`
  }

  /** Whether a capture of `record` cannot prove its bytes by version: git's racy-entry rule. */
  private isRacy(record: HostRecord, stat: HostStat): boolean {
    if (!hasCleanCtime(record.fsType)) return true
    const age = this.calls.now() - stat.ctimeNs
    return age < RACY_WINDOW_NS
  }

  private async pinRevision(record: HostRecord, handle: DataHandle): Promise<ContentRoot> {
    const stat = await hostCall(this.calls.fstat(handle))
    if (!sameHostInode(record, stat)) throw changedOnHost()
    this.clock.observe(record, stat)
    const revisionToken = this.nextRevisionToken++
    this.revisions.set(revisionToken, { record, handle, tuple: contentTuple(stat) })
    return {
      inode: record.ino,
      fileIdentity: this.fileIdentity(record),
      contentVersion: record.contentVersion,
      metadataVersion: record.metadataVersion,
      size: stat.size,
      revisionToken,
      reusable: !this.isRacy(record, stat),
    }
  }

  private async readlinkAt(
    record: HostRecord,
    dir: PathHandle,
    name: HostName,
  ): Promise<Uint8Array | undefined> {
    const bytes = await hostCall(this.calls.readlink(dir, name))
    // The name can change between the two calls; a host swap shows as a changed stat.
    const after = await hostCall(this.calls.lstat(dir, name))
    return sameHostInode(record, after) ? bytes : undefined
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
    let kept = false
    try {
      const { record, created } = await this.recordFor(dir, handle)
      // Linked before it joins the table, so the table never drops it with its parent unpinned.
      this.records.link(record, dir, name)
      if (created) this.records.add(record)
      kept = this.isHoldable(record) && this.held.adopt(record, handle)
      return record
    } finally {
      if (!kept) await this.held.close(handle)
    }
  }

  /**
   * Whether a lookup's handle may stay with `record`: a directory, not an uncrossed mount
   * point. The record is always the table's, since `add` makes room before it inserts.
   */
  private isHoldable(record: HostRecord): boolean {
    return !record.foreign && record.directory !== undefined
  }

  /** What `handle`, a child of `dir`, names: its stat, its host mount and its number. */
  private async identify(dir: HostRecord, handle: HostHandle): Promise<Identity> {
    const stat = await hostCall(this.calls.fstat(handle))
    const mountId = await hostCall(this.calls.mountId(handle))
    const crossed = mountId !== dir.mountId
    const fsType = crossed ? await hostCall(this.calls.statfsType(handle)) : dir.fsType
    const foreign = crossed && !(this.crossMounts && isAllowedFsType(fsType))
    const ino = foreign
      ? this.numbers.foreign(mountId, stat.dev, stat.ino)
      : this.numbers.number(stat.dev, stat.ino)
    return { stat, mountId, fsType, crossed, foreign, ino }
  }

  /** The record of the object `handle` names, a child of `dir`, after the mount checks. */
  private async recordFor(
    dir: HostRecord,
    handle: PathHandle,
  ): Promise<{ readonly record: HostRecord; readonly created: boolean }> {
    const found = await this.identify(dir, handle)
    if (found.foreign && hostKind(found.stat.mode) !== NodeKinds.DIRECTORY) {
      // A file bound from another host mount is never opened or shown.
      throw new VfsErrnoError(Errno.EACCES, "The entry is on another host mount")
    }
    if (found.crossed && this.records.isAncestorOrSelf(found.ino, dir)) {
      // The mount root or a directory above this one, seen again through a host bind mount.
      throw new VfsErrnoError(Errno.EACCES, "The entry is an ancestor on another host mount")
    }
    const known = this.records.get(found.ino)
    if (known) {
      this.clock.observe(known, found.stat)
      return { record: known, created: false }
    }
    const record = createRecord(found, this.clock)
    return { record, created: true }
  }

  /** `record`'s current host stat, from its own handle when it has one. */
  private async statRecord(record: HostRecord): Promise<HostStat> {
    if (record.read) {
      // Held for the call, so the last description closing meanwhile cannot close it under us.
      const handle = await this.acquireRead(record)
      try {
        return await hostCall(this.calls.fstat(handle))
      } finally {
        this.releaseRead(record)
      }
    }
    if (record.directory && !record.foreign) {
      return this.held.use([record], ([handle]) => hostCall(this.calls.fstat(handle!)))
    }
    return this.byLink(record, async (dir, name) => {
      const stat = await hostCall(this.calls.lstat(dir, name))
      return sameHostInode(record, stat) ? stat : undefined
    })
  }

  /**
   * Run `fn` on each name `record` is known by, in its parent's held directory, until one
   * returns a result. A name that is gone or now names another inode is skipped; with none left,
   * the inode reads as removed.
   */
  private async byLink<T>(
    record: HostRecord,
    fn: (dir: PathHandle, name: HostName) => Promise<T | undefined>,
  ): Promise<T> {
    for (const link of record.links) {
      const parent = this.records.get(link.parent)
      if (!parent) continue
      const name = toHostName(link.name)
      const result = await this.held
        .use([parent], ([dir]) => fn(dir!, name))
        .catch((error: unknown) => {
          if (isErrno(error, Errno.ENOENT)) return undefined
          throw error
        })
      if (result !== undefined) return result
    }
    throw changedOnHost()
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

  private async isSameObject(record: HostRecord, handle: HostHandle): Promise<boolean> {
    try {
      const stat = await hostCall(this.calls.fstat(handle))
      if (!sameHostInode(record, stat)) return false
      return (await hostCall(this.calls.mountId(handle))) === record.mountId
    } catch (error) {
      await this.held.close(handle)
      throw error
    }
  }

  private listDirectory(record: HostRecord): Promise<Snapshot> {
    return this.held.use([record], ([dir]) =>
      snapshotListing(
        {
          names: (onName) => this.readNames(dir!, onName),
          describe: (name) => this.describeEntry(record, dir!, name),
        },
        this.listingBudget,
      ),
    )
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
   * One host call of a listing, under the driver-wide cap. A released mount fails it `EIO`, so a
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
      return (await this.identify(dir, handle)).ino
    } finally {
      await this.held.close(handle)
    }
  }

  /** Page `snapshot`, whose budget charge is released when its cursor is, or at once. */
  private pageSnapshot(
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
    snapshot: Snapshot,
  ): DirectoryPage {
    let charged = snapshot.charged
    const release = () => {
      this.listingBudget.release(charged)
      charged = 0
    }
    try {
      return this.cursors.readPage(inode, cursor, limit, () => ({
        entries: snapshot.entries,
        onRelease: release,
      }))
    } catch (error) {
      release()
      throw error
    }
  }

  /** The file's shared read handle, opened on first use and closed at the last release. */
  private async acquireRead(record: HostRecord): Promise<DataHandle> {
    if (record.kind !== NodeKinds.FILE) throw notReadable(record.kind)
    let shared = record.read
    if (!shared) {
      const opened = this.openRead(record)
      const created = { opened, refs: 0 }
      shared = created
      record.read = created
      opened.catch(() => {
        if (record.read === created) record.read = undefined
      })
    }
    shared.refs++
    try {
      return await shared.opened
    } catch (error) {
      shared.refs--
      throw error
    }
  }

  private releaseRead(record: HostRecord): void {
    const shared = record.read
    if (!shared) return
    shared.refs--
    if (shared.refs > 0) return
    record.read = undefined
    void shared.opened.then(
      (handle) => this.held.close(handle),
      () => undefined,
    )
    this.records.trim()
  }

  /**
   * Open the file for reading through a checked `O_PATH` handle's magic link, never by name: the
   * identity check proves the object is the regular file looked up before anything opens it.
   */
  private async openRead(record: HostRecord): Promise<DataHandle> {
    const path = await this.openChecked(record)
    try {
      return await this.held.open(() => this.calls.reopenRead(path))
    } finally {
      await this.held.close(path)
    }
  }

  private async checkRevision(pinned: PinnedRevision): Promise<void> {
    const stat = await hostCall(this.calls.fstat(pinned.handle))
    if (contentTuple(stat) !== pinned.tuple) throw staleRevision()
  }
}

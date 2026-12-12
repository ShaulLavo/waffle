import { NodeKinds } from "../../core/node-kinds.js"
import { RetainedDirCursorTable } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  BLOCK_SIZE,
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
import { changedOnHost, hostCall, toVfsError } from "./errors.js"
import { FsMagic, formatFsType, hasCleanCtime, isAllowedFsType } from "./fs-types.js"
import {
  DataMode,
  nodeHostCalls,
  type DataHandle,
  type HostCalls,
  type HostStat,
  type PathHandle,
  type ProcPath,
} from "./host-calls.js"
import type { Snapshot } from "./listing.js"
import { HostMutations } from "./mutations.js"
import { toHostName, type HostName } from "./names.js"
import { contentTuple, sameHostInode, type HostRecord } from "./records.js"
import { HostTree, type MountedRoot, type TreeOptions } from "./tree.js"

/** git's racy-entry window: a file changed this close to a capture may change again unseen. */
const RACY_WINDOW_NS = 2_000_000_000n

const PROC_PATHS: readonly ProcPath[] = ["/proc", "/proc/self/fd"]
const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)

export interface HostDirectoryOptions extends TreeOptions {
  /** Refuse every change: the driver fails each mutation and write open `EROFS`. */
  readonly readOnly?: boolean
  /** The host calls. Production uses `node:fs`; tests wrap it. */
  readonly calls?: HostCalls
}

const NO_ENTRIES: Snapshot = { entries: [], charged: 0 }

interface PinnedRevision {
  readonly record: HostRecord
  readonly handle: DataHandle
  readonly tuple: string
}

function staleRevision(): VfsErrnoError {
  return new VfsErrnoError(Errno.ESTALE, "The file changed since the revision was captured")
}

function readOnlyMount(): VfsErrnoError {
  return new VfsErrnoError(Errno.EROFS, "The host directory is mounted read-only")
}

/** The data handles a description holds while it is open, one per way it uses the file. */
function descriptionModes(access: DescriptionAccess): DataMode[] {
  const modes: DataMode[] = []
  if (access.read) modes.push(DataMode.READ)
  // A positioned write ignores `O_APPEND`, so an append description holds a plain write handle too.
  if (access.write) modes.push(DataMode.WRITE)
  if (access.write && access.append) modes.push(DataMode.APPEND)
  return modes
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

/**
 * A host directory as a filesystem, on Linux. Every host call names one validated component below
 * a directory handle the driver holds, so resolution never leaves the root, and every descriptor's
 * host mount is checked.
 */
export class HostDirectoryDriver implements FilesystemDriver {
  readonly kind = DriverKind.HOST
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId
  readonly readOnlyDriver: boolean

  private readonly tree: HostTree
  private readonly mutations: HostMutations
  private readonly cursors = new RetainedDirCursorTable()
  private readonly revisions = new Map<bigint, PinnedRevision>()
  private releasing: Promise<void> | undefined
  private nextRevisionToken = 1n

  private constructor(calls: HostCalls, root: MountedRoot, options: HostDirectoryOptions) {
    this.tree = new HostTree(calls, root, options)
    this.mutations = new HostMutations(this.tree)
    this.volumeId = this.tree.volumeId
    this.devId = this.tree.devId
    this.rootInode = this.tree.rootInode
    this.readOnlyDriver = options.readOnly === true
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
    return this.tree.held.settledDescriptorCount()
  }

  lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    return this.tree.lifetime.run(async () => {
      const dir = this.tree.requireDirectory(directory)
      const record = await this.tree.lookup(dir, toHostName(name))
      if (!record) return undefined
      return {
        inode: this.tree.view(record),
        entryVersion: this.tree.entryVersion(dir, record, name),
      }
    })
  }

  getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.tree.lifetime.run(async () => {
      const record = this.tree.records.require(inode)
      await this.tree.refresh(record)
      return this.tree.view(record)
    })
  }

  readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    return this.tree.lifetime.run(async () => {
      const record = this.tree.records.require(inode)
      if (record.kind !== NodeKinds.SYMLINK) throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
      const target = await this.tree.byLink(record, (dir, name) =>
        this.readlinkAt(record, dir, name),
      )
      return { target: new Uint8Array(target), magicLink: false }
    })
  }

  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    return this.tree.lifetime.run(async () => {
      const pinned = this.revisions.get(revision.revisionToken)
      if (!pinned || pinned.record.ino !== revision.inode) {
        throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active")
      }
      if (startPage < 0n || pageCount < 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid page range")
      }
      await this.checkRevision(pinned)
      const bytes = new Uint8Array(pageCount * BLOCK_SIZE)
      await readFully(this.tree.calls, pinned.handle, bytes, startPage * BLOCK_SIZE_BIG)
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
    return this.tree.lifetime.run(async () => {
      if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset")
      const record = this.tree.records.require(inode)
      return this.tree.data.use(record, DataMode.READ, (handle) =>
        readFully(this.tree.calls, handle, into, offset),
      )
    })
  }

  readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    return this.tree.lifetime.run(async () => {
      const record = this.tree.requireDirectory(inode)
      if (cursor.handleId !== undefined) {
        // A live cursor pages from its snapshot; the table refuses one it no longer has.
        return this.cursors.readPage(inode, cursor, limit, () => {
          throw new VfsErrnoError(Errno.EBADF, "Directory cursor is no longer active")
        })
      }
      const snapshot = record.foreign ? NO_ENTRIES : await this.tree.list(record)
      return this.pageSnapshot(inode, cursor, limit, snapshot)
    })
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.cursors.close(cursor)
  }

  /** The one way the guest changes the host directory: refused outright on a read-only mount. */
  apply(_context: CallerContext, transaction: PreparedMutation): Promise<AppliedMutation> {
    return this.tree.lifetime.run(async () => {
      if (this.readOnlyDriver) throw readOnlyMount()
      return this.mutations.apply(transaction)
    })
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return this.tree.lifetime.run(async () => {
      const record = this.tree.records.require(inode)
      const handle = await this.tree.data.acquire(record, DataMode.READ)
      try {
        return await this.pinRevision(record, handle)
      } catch (error) {
        this.tree.data.release(record, DataMode.READ)
        throw error
      }
    })
  }

  releaseRevision(revision: ContentRoot): void {
    const pinned = this.revisions.get(revision.revisionToken)
    if (!pinned) return
    this.revisions.delete(revision.revisionToken)
    this.tree.data.release(pinned.record, DataMode.READ)
  }

  /**
   * A description holds one shared handle for each way it uses the file. Directories need
   * nothing more than the `retainOpen` every description takes, and a search-only open opens
   * nothing. A file the driver just created passes its creating handle on.
   */
  openDescription(
    _context: CallerContext,
    inode: InodeId,
    access: DescriptionAccess,
  ): Promise<void> {
    return this.tree.lifetime.run(async () => {
      if (access.write && this.readOnlyDriver) throw readOnlyMount()
      const record = this.tree.records.require(inode)
      if (record.kind === NodeKinds.DIRECTORY) return
      const held: DataMode[] = []
      try {
        for (const mode of descriptionModes(access)) {
          await this.tree.data.acquire(record, mode)
          held.push(mode)
        }
      } catch (error) {
        for (const mode of held) this.tree.data.release(record, mode)
        throw error
      } finally {
        this.tree.data.settleCreated(record)
      }
    })
  }

  closeDescription(inode: InodeId, access: DescriptionAccess): void {
    const record = this.tree.records.get(inode)
    if (!record || record.kind === NodeKinds.DIRECTORY) return
    for (const mode of descriptionModes(access)) this.tree.data.release(record, mode)
  }

  retainOpen(inode: InodeId): void {
    this.retain(this.tree.records.require(inode))
  }

  tryRetainOpen(inode: InodeId): boolean {
    const record = this.tree.records.get(inode)
    if (!record) return false
    this.retain(record)
    return true
  }

  releaseOpen(inode: InodeId): void {
    const record = this.tree.records.get(inode)
    if (!record || record.retains === 0) return
    record.retains--
    this.tree.held.pinChanged(record)
    this.tree.records.trim()
  }

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    const record = this.tree.records.get(inode)
    if (!record || record.kind !== NodeKinds.DIRECTORY) return undefined
    const link = record.links[0]
    return link && { parent: link.parent, name: new Uint8Array(link.name) }
  }

  async getParentLinks(
    inode: InodeId,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const links = this.tree.records.get(inode)?.links ?? []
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
    await this.tree.lifetime.release()
    this.cursors.clear()
    this.revisions.clear()
    await this.tree.release()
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
      this.tree.listingBudget.release(charged)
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

  private retain(record: HostRecord): void {
    record.retains++
    this.tree.held.pinChanged(record)
  }

  /** Whether a capture of `record` cannot prove its bytes by version: git's racy-entry rule. */
  private isRacy(record: HostRecord, stat: HostStat): boolean {
    if (!hasCleanCtime(record.fsType)) return true
    const age = this.tree.calls.now() - stat.ctimeNs
    return age < RACY_WINDOW_NS
  }

  private async pinRevision(record: HostRecord, handle: DataHandle): Promise<ContentRoot> {
    const stat = await hostCall(this.tree.calls.fstat(handle))
    if (!sameHostInode(record, stat)) throw changedOnHost()
    this.tree.clock.observe(record, stat)
    const revisionToken = this.nextRevisionToken++
    this.revisions.set(revisionToken, { record, handle, tuple: contentTuple(stat) })
    return {
      inode: record.ino,
      fileIdentity: this.tree.fileIdentity(record),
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
    const bytes = await hostCall(this.tree.calls.readlink(dir, name))
    // The name can change between the two calls; a host swap shows as a changed stat.
    const after = await hostCall(this.tree.calls.lstat(dir, name))
    return sameHostInode(record, after) ? bytes : undefined
  }

  private async checkRevision(pinned: PinnedRevision): Promise<void> {
    const stat = await hostCall(this.tree.calls.fstat(pinned.handle))
    if (contentTuple(stat) !== pinned.tuple) throw staleRevision()
  }
}

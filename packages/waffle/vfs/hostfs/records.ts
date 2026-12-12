import { NodeKinds } from "../../core/node-kinds.js"
import type { InodeId, InodeRecord, NodeKind, ParentLink } from "../types.js"
import { hasStableBirthTime } from "./fs-types.js"
import type { DataHandle, DataMode, HostStat, PathHandle } from "./host-calls.js"

/** `st_mode`'s file type field and its values. */
const S_IFMT = 0o170000
const FileType = {
  FIFO: 0o010000,
  CHARACTER: 0o020000,
  DIRECTORY: 0o040000,
  BLOCK: 0o060000,
  REGULAR: 0o100000,
  SYMLINK: 0o120000,
  SOCKET: 0o140000,
} as const
const PERMISSION_BITS = 0o7777
/** Setuid and setgid, stripped from files: a guest never gains a host id. */
const SETID_BITS = 0o6000
/** Linux's `overflowuid`/`overflowgid`: every host id the owner map does not name. */
const OVERFLOW_ID = 65534
const ROOT_ID = 0

const KIND_BY_TYPE: ReadonlyMap<number, NodeKind> = new Map([
  [FileType.FIFO, NodeKinds.FIFO],
  [FileType.CHARACTER, NodeKinds.DEVICE],
  [FileType.DIRECTORY, NodeKinds.DIRECTORY],
  [FileType.BLOCK, NodeKinds.DEVICE],
  [FileType.REGULAR, NodeKinds.FILE],
  [FileType.SYMLINK, NodeKinds.SYMLINK],
  [FileType.SOCKET, NodeKinds.SOCKET],
])

export function hostKind(mode: number): NodeKind {
  const kind = KIND_BY_TYPE.get(mode & S_IFMT)
  if (!kind) throw new RangeError(`Unknown host file type ${(mode & S_IFMT).toString(8)}`)
  return kind
}

function isCharacterDevice(mode: number): boolean {
  return (mode & S_IFMT) === FileType.CHARACTER
}

/** A host id as guests see it: the Node process's own ids map to the owner, root stays root. */
export interface OwnerMap {
  readonly owner: { readonly uid: number; readonly gid: number }
  readonly process: { readonly uid: number; readonly gid: number }
}

function mapId(id: number, processId: number, ownerId: number): number {
  if (id === processId) return ownerId
  if (id === ROOT_ID) return ROOT_ID
  return OVERFLOW_ID
}

/** A refcounted data handle on a file, shared by everything that uses its mode. */
export interface SharedDataHandle {
  readonly opened: Promise<DataHandle>
  /** The descriptor once `opened` settles with one. */
  handle: DataHandle | undefined
  refs: number
}

/** The held `O_PATH` handle of a directory, and what keeps it open. */
interface HeldDirectory {
  handle: PathHandle | undefined
  /** A reopen in progress, shared by every caller that needs the handle meanwhile. */
  opening: Promise<PathHandle> | undefined
  /** Host calls running on the handle; a handle with any is never closed. */
  inFlight: number
}

/** What the driver knows about one host inode. */
export interface HostRecord {
  readonly ino: InodeId
  readonly hostDev: bigint
  readonly hostIno: bigint
  readonly kind: NodeKind
  /** The host mount the inode is on, from its descriptor's `fdinfo`. */
  readonly mountId: bigint
  /** The host filesystem type the inode is on. */
  readonly fsType: bigint
  /** A host mount point the mount does not cross: shown as an empty, read-only directory. */
  readonly foreign: boolean
  /** Every name the driver has seen for it; a directory has exactly one, the root none. */
  readonly links: ParentLink[]
  stat: HostStat
  contentTuple: string
  metadataTuple: string
  dirTuple: string
  contentVersion: string
  metadataVersion: string
  dirRevision: bigint
  /** `retainOpen` references: cwds, rooted handles, open descriptions and mount roots. */
  retains: number
  /** Records that name this one as a parent; a parent outlives its children. */
  children: number
  readonly directory: HeldDirectory | undefined
  /** Open data handles by mode; one handle may serve more than one mode. */
  readonly data: Map<DataMode, SharedDataHandle>
}

export function contentTuple(stat: HostStat): string {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function metadataTuple(stat: HostStat): string {
  return `${stat.mode}:${stat.uid}:${stat.gid}:${stat.nlink}:${stat.ctimeNs}`
}

function dirTuple(stat: HostStat): string {
  return `${stat.mtimeNs}:${stat.ctimeNs}`
}

/** Which of a record's versions a change the driver applied moves. */
export interface AppliedChange {
  readonly content?: boolean
  readonly metadata?: boolean
  readonly directory?: boolean
}

/**
 * Versions for one mount. Every version comes from one counter, so none is handed out twice, even
 * to a record evicted and made again; a record takes a new one only when what it covers changes.
 */
export class VersionClock {
  private next = 1n

  take(): bigint {
    return this.next++
  }

  /**
   * Record `stat` after the driver changed `record` itself: the versions `changed` names move even
   * when a change landed within the host's timestamp granularity and left the tuple as it was.
   */
  applied(record: HostRecord, stat: HostStat, changed: AppliedChange): void {
    this.observe(record, stat)
    if (changed.content) record.contentVersion = String(this.take())
    if (changed.metadata) record.metadataVersion = String(this.take())
    if (changed.directory) record.dirRevision = this.take()
  }

  /** Record `stat` on `record`, moving each version whose observed host tuple changed. */
  observe(record: HostRecord, stat: HostStat): void {
    record.stat = stat
    const content = contentTuple(stat)
    if (content !== record.contentTuple) {
      record.contentTuple = content
      record.contentVersion = String(this.take())
    }
    const metadata = metadataTuple(stat)
    if (metadata !== record.metadataTuple) {
      record.metadataTuple = metadata
      record.metadataVersion = String(this.take())
    }
    const dir = dirTuple(stat)
    if (dir !== record.dirTuple) {
      record.dirTuple = dir
      record.dirRevision = this.take()
    }
  }
}

export interface NewRecord {
  readonly ino: InodeId
  readonly stat: HostStat
  readonly mountId: bigint
  readonly fsType: bigint
  readonly foreign: boolean
}

export function createRecord(fields: NewRecord, clock: VersionClock): HostRecord {
  const kind = hostKind(fields.stat.mode)
  return {
    ino: fields.ino,
    hostDev: fields.stat.dev,
    hostIno: fields.stat.ino,
    kind,
    mountId: fields.mountId,
    fsType: fields.fsType,
    foreign: fields.foreign,
    links: [],
    stat: fields.stat,
    contentTuple: contentTuple(fields.stat),
    metadataTuple: metadataTuple(fields.stat),
    dirTuple: dirTuple(fields.stat),
    contentVersion: String(clock.take()),
    metadataVersion: String(clock.take()),
    dirRevision: clock.take(),
    retains: 0,
    children: 0,
    directory:
      kind === NodeKinds.DIRECTORY
        ? { handle: undefined, opening: undefined, inFlight: 0 }
        : undefined,
    data: new Map(),
  }
}

/** The mode a guest's `chmod` or create sets on a host file: never setuid or setgid. */
export function hostFileMode(mode: number): number {
  return mode & PERMISSION_BITS & ~SETID_BITS
}

/** The mode a guest's `chmod` or `mkdir` sets on a host directory. */
export function hostDirectoryMode(mode: number): number {
  return mode & PERMISSION_BITS
}

/**
 * Whether `stat` names the same host inode as `record`. ext4 and others hand a freed inode number
 * to the next object created, so a file put where a removed one was can carry its number. An
 * object's type never changes, and on a filesystem whose birth times are stable neither does its
 * birth time, so either differing is a different object. Elsewhere a same-type replacement that
 * reuses the number reads as the same inode, still inside the mount.
 */
export function sameHostInode(record: HostRecord, stat: HostStat): boolean {
  if (stat.dev !== record.hostDev || stat.ino !== record.hostIno) return false
  if ((stat.mode & S_IFMT) !== (record.stat.mode & S_IFMT)) return false
  return !hasStableBirthTime(record.fsType) || stat.birthtimeNs === record.stat.birthtimeNs
}

/**
 * Whether the driver holds a host descriptor on `record`'s object. While it does, the host cannot
 * free the inode, so its number names no other object.
 */
export function holdsHostDescriptor(record: HostRecord): boolean {
  for (const shared of record.data.values()) if (shared.handle) return true
  return record.directory?.handle !== undefined
}

export interface RecordView {
  readonly devId: bigint
  readonly fileIdentity: string
  readonly owners: OwnerMap
}

/** `record` as the VFS sees it. */
export function toInodeRecord(record: HostRecord, view: RecordView): InodeRecord {
  const { stat } = record
  const permissions = stat.mode & PERMISSION_BITS
  const mode = record.kind === NodeKinds.FILE ? permissions & ~SETID_BITS : permissions
  const { owner, process } = view.owners
  return {
    ino: record.ino,
    dev: view.devId,
    kind: record.kind,
    mode,
    uid: mapId(stat.uid, process.uid, owner.uid),
    gid: mapId(stat.gid, process.gid, owner.gid),
    nlink: stat.nlink,
    size: stat.size,
    blocks: stat.blocks,
    atimeNs: stat.atimeNs,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    fileIdentity: view.fileIdentity,
    contentVersion: record.contentVersion,
    metadataVersion: record.metadataVersion,
    dirRevision: record.dirRevision,
    inodeSealed: false,
    treeSealed: false,
    ...(isCharacterDevice(stat.mode) ? { rdev: stat.rdev } : {}),
  }
}

/** Whether nothing but the record cache holds `record`, so it may be evicted. */
export function isRecordIdle(record: HostRecord): boolean {
  if (record.retains > 0 || record.children > 0) return false
  if (record.data.size > 0) return false
  return (record.directory?.inFlight ?? 0) === 0 && record.directory?.opening === undefined
}

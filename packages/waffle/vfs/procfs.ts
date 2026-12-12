import {
  RetainedDirCursorTable,
  bytesEqual,
  compareBytes,
  copyBytesFrom,
  parseDecimalUint,
} from "./bytes.js"
import { COMM_BYTES } from "./kernel/image-record.js"
import { allocateDeviceId } from "./device-ids.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "./errno.js"
import {
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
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
  DriverKind,
} from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  renderComm,
  renderStat,
  renderStatm,
  renderStatus,
  type ProcfsProcessSnapshot,
} from "./procfs-files.js"
import {
  INO_ROOT,
  INO_SELF,
  systemChild,
  systemChildren,
  systemEntry,
  type ProcfsSystem,
  type ProcfsTally,
  type ProcfsCounters,
  type SystemEntry,
} from "./procfs-system.js"

const utf8Encoder = new TextEncoder()

const NAME_SELF = utf8Encoder.encode("self")
const NAME_CMDLINE = utf8Encoder.encode("cmdline")
const NAME_COMM = utf8Encoder.encode("comm")
const NAME_EXE = utf8Encoder.encode("exe")
const NAME_FD = utf8Encoder.encode("fd")
const NAME_STAT = utf8Encoder.encode("stat")
const NAME_STATM = utf8Encoder.encode("statm")
const TASK_DIRECTORY = "task"
const NAME_TASK = utf8Encoder.encode(TASK_DIRECTORY)
const NAME_STATUS = utf8Encoder.encode("status")

export interface ProcfsLookup {
  /** Only stat and status renders need to sample a running task's park lane. */
  readonly sampleState?: boolean
  readonly caller?: CallerContext
}

export interface ProcfsHooks {
  cpuTicks(cpus: number): number[]
  loadAverages(): string
  taskCounts(): { running: number; tasks: number }
  listPids(): readonly number[]
  /** The pid `/proc/self` names for `caller`'s context, or none when it runs for no process. */
  selfPid(caller: CallerContext): number | undefined
  /** One snapshot of the task and its group. */
  getProcess(pid: number, lookup?: ProcfsLookup): ProcfsProcessSnapshot | undefined
  /** Assign a name to the selected task in the writer's group. */
  setComm(caller: CallerContext, tid: number, bytes: Uint8Array, expectedImage?: bigint): void
  /** The last pid issued among the processes the kernel has run; it never goes down. */
  lastPid(): number
}

const NS_PER_MS = 1_000_000n
const MAX_PROC_PID = 0x7fff_ffff
// A held fd link keeps its owner permission bits after the descriptor closes. Store them
// above the descriptor number so lookup and readdir can name the same inode without a cache.
const MAX_PROC_FD = 0x01ff_ffff
const FD_MODE_SHIFT = 29n
const FD_PAYLOAD_MASK = 0x0fff_ffffn
const OWNER_SHIFT = 6
const OWNER_MASK = 0o7n
const FD_LINK_SIZE = 64n
type ProcFd = ProcfsProcessSnapshot["fds"][number]
const FD_OWNER_BITS: Readonly<Record<ProcFd["access"], number>> = {
  read: 0o5,
  write: 0o3,
  readwrite: 0o7,
  search: 0,
}

// Ordinary entries have bit 63 clear (system entries occupy 1..11). A nested directory
// needs all 62 remaining bits for its parent alias and task. A file follows just the task.
const TASK_ID_BITS = 31n
const TASK_ID_MASK = BigInt(MAX_PROC_PID)
const TASK_DIR_PREFIX = 2n << 62n
const TASK_FILE_PREFIX = 3n << 62n
const TAG_BITS = 4n
const TAG_MASK = (1n << TAG_BITS) - 1n

type ProcTag =
  | typeof TASK_DIRECTORY
  | "dir"
  | "exe"
  | "status"
  | "cmdline"
  | "fd_dir"
  | "fd_entry"
  | "stat"
  | "statm"
  | "comm"

/** Each tag's code in an inode's low four bits. */
const PROC_TAG_CODE: Readonly<Record<ProcTag, bigint>> = {
  dir: 0n,
  exe: 1n,
  status: 2n,
  cmdline: 3n,
  fd_dir: 4n,
  fd_entry: 5n,
  stat: 6n,
  statm: 7n,
  comm: 8n,
  [TASK_DIRECTORY]: 9n,
}
/** The tags by code, so an inode decodes back to its tag. */
const PROC_TAGS: readonly ProcTag[] = procTagsByCode()

function procTagsByCode(): ProcTag[] {
  const tags = Object.keys(PROC_TAG_CODE).filter(isProcTag)
  tags.sort((a, b) => Number(PROC_TAG_CODE[a] - PROC_TAG_CODE[b]))
  return tags
}

/**
 * What a `/proc/<pid>` inode names. It binds to the pid, which names one process for its whole
 * life because pids are never reused: an open file outlives exec, as on Linux, and fails once
 * the process is reaped.
 */
interface ProcBinding {
  /** For a task entry this is the tid, including the leader in its own task directory. */
  readonly pid: number
  readonly task?: boolean
  /** Only a nested directory remembers the numeric parent of its task list. */
  readonly alias?: number
  readonly tag: ProcTag
  readonly fd: number
}

/**
 * The entries a zombie keeps, as Linux's do until the reap: its name, state, counters, leader and
 * empty descriptor directory.
 */
const ZOMBIE_TAGS: ReadonlySet<ProcTag> = new Set([
  "dir",
  "fd_dir",
  "status",
  "stat",
  "statm",
  "comm",
  TASK_DIRECTORY,
])
/** Linux's `seq_file` entries, whose `seq_lseek` refuses `SEEK_END`. */
const SEQUENCE_TAGS: ReadonlySet<ProcTag> = new Set(["status", "stat", "statm", "comm"])
/**
 * The version an entry reports once its process is gone. Every shown process has a filesystem
 * context, and no context key is 0 (`NO_CONTEXT`), so no live image shares it.
 */
const GONE_VERSION = 0n
/** Linux's `GLOBAL_ROOT_UID`/`GLOBAL_ROOT_GID`: owns `/proc` and reaped pid directories. */
const ROOT_ID = 0
/** The version of every machine-wide entry, which names no process and so no image. */
const SYSTEM_VERSION = 1n

/** What an entry is, by its tag: its kind, mode and link count, which outlive its process. */
interface ProcEntryShape {
  readonly kind: InodeRecord["kind"]
  readonly mode: number | ((ino: InodeId) => number)
  readonly nlink: bigint
  readonly magicLink?: true
  readonly size?: bigint
}
const ENTRY_SHAPES: Readonly<Record<ProcTag, ProcEntryShape>> = {
  [TASK_DIRECTORY]: { kind: "directory", mode: 0o555, nlink: 2n },
  dir: { kind: "directory", mode: 0o555, nlink: 2n },
  fd_dir: { kind: "directory", mode: 0o500, nlink: 2n },
  exe: { kind: "symlink", mode: 0o777, nlink: 1n, magicLink: true },
  // A generated file reports size 0, as on Linux; readers read it to end of file.
  status: { kind: "file", mode: 0o444, nlink: 1n },
  cmdline: { kind: "file", mode: 0o444, nlink: 1n },
  stat: { kind: "file", mode: 0o444, nlink: 1n },
  statm: { kind: "file", mode: 0o444, nlink: 1n },
  comm: { kind: "file", mode: 0o644, nlink: 1n },
  fd_entry: {
    kind: "symlink",
    size: FD_LINK_SIZE,
    mode: (ino) => Number((ino >> FD_MODE_SHIFT) & OWNER_MASK) << OWNER_SHIFT,
    nlink: 1n,
    magicLink: true,
  },
}
/** What a zombie's other files render once its image is gone. */
const EMPTY = new Uint8Array(0)

/** Bijective stateless packing of (pid, fd, tag) into an InodeId (zero map growth). */
function encodeProcIno(pid: number, tag: ProcTag, fd: number): InodeId {
  return (BigInt(pid) << 32n) | (BigInt(fd) << TAG_BITS) | PROC_TAG_CODE[tag]
}

function fdIno(pid: number, entry: ProcFd): InodeId {
  const owner = BigInt(FD_OWNER_BITS[entry.access])
  return encodeProcIno(pid, "fd_entry", entry.fd) | (owner << FD_MODE_SHIFT)
}

function taskDirIno(alias: number, tid: number): InodeId {
  return TASK_DIR_PREFIX | (BigInt(alias) << TASK_ID_BITS) | BigInt(tid)
}

function decodeProcIno(ino: InodeId): ProcBinding | undefined {
  if (ino >> 64n !== 0n) return undefined
  if (ino >= TASK_DIR_PREFIX && ino < TASK_FILE_PREFIX) {
    const alias = Number((ino >> TASK_ID_BITS) & TASK_ID_MASK)
    const pid = Number(ino & TASK_ID_MASK)
    if (!alias || !pid) return undefined
    return { pid, alias, tag: "dir", fd: 0, task: true }
  }
  const tag = PROC_TAGS[Number(ino & TAG_MASK)]
  if (!tag) return undefined
  if (ino >= TASK_FILE_PREFIX) {
    const pid = Number((ino ^ TASK_FILE_PREFIX) >> TAG_BITS)
    if (!pid || pid > MAX_PROC_PID || !TASK_FILES.has(tag)) return undefined
    return { pid, tag, fd: 0, task: true }
  }
  const pid = Number(ino >> 32n)
  const payload = Number((ino >> TAG_BITS) & FD_PAYLOAD_MASK)
  if (!pid || (tag !== "fd_entry" && payload !== 0)) return undefined
  return { pid, tag, fd: payload & MAX_PROC_FD }
}

let nextProcfsId = 1

/**
 * Virtual /proc filesystem; each `/proc/<pid>` file binds to the pid's lifetime. The
 * machine-wide files come from `procfs-system.ts`.
 */
export class ProcfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.PROCFS
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId = INO_ROOT
  readonly readOnlyDriver = false

  /** Every entry's timestamps: the kernel's boot, on the clock `/proc` counts time with. */
  private readonly bootTimeNs: bigint
  private readonly dirCursors = new RetainedDirCursorTable()
  // Keep the last owner of open files, links and task lists, never a row or descriptor table.
  private readonly held = new Map<InodeId, { uid: number; gid: number; refs: number }>()
  private readonly system: ProcfsSystem
  /** The highest last pid reported, so `loadavg` and `stat` never report a lower one. */
  private lastPidReported = 0

  constructor(
    private readonly hooks: ProcfsHooks,
    options: {
      readonly volumeId?: VolumeId
      readonly devId?: bigint
      /** What the machine-wide files report, on the clock process start times use. */
      readonly system: ProcfsSystem
    },
  ) {
    const seq = nextProcfsId++
    this.system = options.system
    this.bootTimeNs = BigInt(Math.floor(this.system.clock.bootEpochMs)) * NS_PER_MS
    this.volumeId = options.volumeId ?? `procfs-${seq}`
    this.devId = options.devId ?? allocateDeviceId()
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(context, name)
    const system = systemEntry(directory)
    if (system) return this.lookupSystem(system, name)
    const binding = this.requireBinding(directory)
    const proc = this.requireProcess(binding, Errno.ENOENT, context)
    if (binding.tag === TASK_DIRECTORY) return this.lookupTask(proc, name, binding.pid, context)
    if (binding.tag === "dir") return this.lookupPidDir(proc, name, binding)
    if (binding.tag === "fd_dir") return this.lookupFdDir(proc, name, binding.pid)
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) {
      return this.makeRecord(INO_ROOT, "directory", 0o555, ROOT_ID, ROOT_ID, 0n, 2n, 1n)
    }
    if (inode === INO_SELF) {
      return this.selfRecord(this.requireSelfTarget(context))
    }
    const system = systemEntry(inode)
    if (system) return this.systemRecord(system)
    const binding = this.requireBinding(inode)
    const proc = this.boundProcess(binding, context)
    const shape = ENTRY_SHAPES[binding.tag]
    // Of Waffle's pid entries, only the pid directory uses Linux's pid_getattr root fallback.
    // The fd directory needs a task. Files, links and the task list keep their last owner.
    if (proc) return this.liveRecord(inode, binding.tag, proc)
    const owner = this.held.get(inode)
    if (owner) return this.shapedRecord(inode, shape, owner.uid, owner.gid, GONE_VERSION)
    if (binding.tag === "dir")
      return this.shapedRecord(inode, shape, ROOT_ID, ROOT_ID, GONE_VERSION)
    throw new VfsErrnoError(Errno.ENOENT, "Process entry no longer exists")
  }

  async readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    if (inode === INO_SELF) {
      return { target: this.requireSelfTarget(context), magicLink: false }
    }
    if (systemEntry(inode)) throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
    const binding = this.requireBinding(inode)
    if (!ENTRY_SHAPES[binding.tag].magicLink) throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
    // Linux 6.18 proc_pid_readlink checks access to a held link before resolving its target.
    const proc = this.requireProcess(binding, Errno.EACCES, context)
    if (binding.tag === "exe") {
      if (!proc.exePath) throw new VfsErrnoError(Errno.ENOENT, "Process image has no executable")
      return { target: new Uint8Array(proc.exePath), magicLink: true }
    }
    const fdEntry = proc.fds.find((entry) => entry.fd === binding.fd)
    if (!fdEntry) throw new VfsErrnoError(Errno.ENOENT, "Descriptor does not exist")
    return { target: new Uint8Array(fdEntry.label), magicLink: true }
  }

  async readPages(): Promise<readonly Uint8Array[]> {
    throw new VfsErrnoError(Errno.ENOTSUP, "procfs does not support page leases")
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset")
    return copyBytesFrom(await this.renderFile(_context, inode), offset, into)
  }

  /**
   * Linux seq_lseek refuses SEEK_END. Directories seek against i_size (zero) even when
   * proc_fd_getattr reports a descriptor count or the task has been reaped.
   */
  seekEnd(inode: InodeId): bigint | undefined {
    const system = systemEntry(inode)
    const tag = decodeProcIno(inode)?.tag
    if (system?.sequence || (tag !== undefined && SEQUENCE_TAGS.has(tag))) {
      throw new VfsErrnoError(Errno.EINVAL, "A sequence file has no end to seek from")
    }
    const kind = tag === undefined ? system?.kind : ENTRY_SHAPES[tag].kind
    if (inode === INO_ROOT || kind === NodeKinds.DIRECTORY) return 0n
    return undefined
  }

  /** One whole render of a `/proc` file; an open file description keeps it (`seq_file`). */
  async renderFile(context: CallerContext, inode: InodeId): Promise<Uint8Array> {
    const system = systemEntry(inode)
    if (system) return this.renderSystemFile(system)
    const binding = this.requireBinding(inode)
    // An open file whose process was reaped reads ESRCH, as Linux's proc_single_show does.
    const proc = this.hooks.getProcess(binding.pid, {
      caller: context,
      sampleState: binding.tag === "stat" || binding.tag === "status",
    })
    if (!proc) throw new VfsErrnoError(Errno.ESRCH, "Process does not exist")
    // A file opened before the exit reads empty, as Linux's cmdline does once the image is gone.
    if (proc.zombie && !ZOMBIE_TAGS.has(binding.tag)) return EMPTY
    return this.materializeFile(proc, binding)
  }

  async readDirectory(
    context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    if (inode === INO_ROOT) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotRootEntries(),
      }))
    }
    const system = systemEntry(inode)
    if (system) {
      if (system.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
      }
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: systemChildren(inode).map(systemDirectoryEntry),
      }))
    }
    const binding = this.requireBinding(inode)
    // Linux's proc_pident_readdir fails ENOENT once the task is gone; only reads give ESRCH.
    const proc = this.requireProcess(binding, Errno.ENOENT, context)
    if (binding.tag === TASK_DIRECTORY) {
      return this.dirCursors.readPage(inode, cursor, limit, () => {
        // The shared cursor resumes with a bytewise search, including across digit widths.
        const entries = proc.tids.map((tid) => taskDirectoryEntry(binding.pid, tid))
        entries.sort((a, b) => compareBytes(a.name, b.name))
        return { entries }
      })
    }
    if (binding.tag === "dir") {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotPidEntries(proc, binding),
      }))
    }
    if (binding.tag === "fd_dir") {
      const page = this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotFdEntries(proc, binding.pid),
      }))
      // A cursor started before exit can still hold the live table. Drop its remaining page.
      if (!proc.zombie || !page.entries.length) return page
      if (page.nextCursor) this.dirCursors.close(page.nextCursor)
      return { entries: [], done: true, nextCursor: undefined }
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor)
  }

  /** Linux comm_write accepts the whole write but copies only the leading task name. */
  async writeControl(
    writer: CallerContext,
    inode: InodeId,
    source: Uint8Array | (() => Promise<Uint8Array | undefined>),
  ): Promise<number> {
    const binding = decodeProcIno(inode)
    if (binding?.tag !== "comm") throw new VfsErrnoError(Errno.EROFS, "Read-only procfs entry")
    // A held file follows exec between calls. An in-progress transfer cannot rename its successor.
    const image =
      typeof source === "function"
        ? (this.hooks.getProcess(binding.pid, { caller: writer })?.image ?? GONE_VERSION)
        : undefined
    let frame = typeof source === "function" ? await source() : source
    // An interrupted transfer can end before its first frame. An empty frame clears comm.
    if (frame === undefined) return 0
    const prefix = new Uint8Array(COMM_BYTES)
    let count = 0
    while (frame?.byteLength) {
      if (count < COMM_BYTES) prefix.set(frame.subarray(0, COMM_BYTES - count), count)
      count += frame.byteLength
      frame = typeof source === "function" ? await source() : undefined
    }
    this.hooks.setComm(writer, binding.pid, prefix, image)
    return count
  }

  async apply(_context: CallerContext, _tx: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "Cannot mutate procfs storage")
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "procfs does not support content revisions")
  }

  releaseRevision(): void {}
  retainOpen(inode: InodeId, record?: InodeRecord): void {
    const binding = decodeProcIno(inode)
    if (!binding) return
    const { tag } = binding
    if (tag !== TASK_DIRECTORY && ENTRY_SHAPES[tag].kind === NodeKinds.DIRECTORY) return
    const owner = this.held.get(inode)
    if (owner) {
      owner.refs++
      return
    }
    // The caller may be a live fork child with no published row. Keep the identity its walk saw.
    const proc = record ?? this.hooks.getProcess(binding.pid)
    if (!proc) throw new VfsErrnoError(Errno.ENOENT, "Process was reaped before open")
    this.held.set(inode, { uid: proc.uid, gid: proc.gid, refs: 1 })
  }

  releaseOpen(inode: InodeId): void {
    const owner = this.held.get(inode)
    if (!owner) return
    owner.refs--
    if (!owner.refs) this.held.delete(inode)
  }

  async getDirectoryParent(
    inode: InodeId,
    caller?: CallerContext,
  ): Promise<ParentLink | undefined> {
    if (inode === INO_ROOT) return undefined
    const system = systemEntry(inode)
    if (system?.kind === NodeKinds.DIRECTORY) {
      return { parent: system.parent, name: new Uint8Array(system.name) }
    }
    const binding = decodeProcIno(inode)
    if (!binding) return undefined
    this.requireProcess(binding, Errno.ENOENT, caller)
    if (binding.tag === TASK_DIRECTORY)
      return { parent: encodeProcIno(binding.pid, "dir", 0), name: new Uint8Array(NAME_TASK) }
    if (binding.alias !== undefined) {
      return {
        parent: encodeProcIno(binding.alias, TASK_DIRECTORY, 0),
        name: utf8Encoder.encode(String(binding.pid)),
      }
    }
    if (binding.tag === "dir") {
      return { parent: INO_ROOT, name: utf8Encoder.encode(String(binding.pid)) }
    }
    if (binding.tag === "fd_dir") {
      return { parent: encodeProcIno(binding.pid, "dir", 0), name: new Uint8Array(NAME_FD) }
    }
    return undefined
  }

  async getParentLinks(): Promise<{
    readonly links: readonly ParentLink[]
    readonly truncated: boolean
  }> {
    return { links: [], truncated: false }
  }

  async release(): Promise<void> {
    this.dirCursors.clear()
    this.held.clear()
  }

  /** `/proc/self`'s target for `context`; a caller that runs for no process has none. */
  private requireSelfTarget(context: CallerContext): Uint8Array {
    const self = this.hooks.selfPid(context)
    if (self === undefined) throw new VfsErrnoError(Errno.ENOENT, "No process for /proc/self")
    return utf8Encoder.encode(String(self))
  }

  private requireBinding(ino: InodeId): ProcBinding {
    const binding = decodeProcIno(ino)
    if (!binding) throw new VfsErrnoError(Errno.ENOENT, "Unknown procfs inode")
    return binding
  }

  private boundProcess(
    binding: ProcBinding,
    caller?: CallerContext,
  ): ProcfsProcessSnapshot | undefined {
    const task = this.hooks.getProcess(binding.pid, { caller })
    if (binding.alias !== undefined && !task?.tids.includes(binding.alias)) return undefined
    return task
  }

  /** The process `binding` names, failing with `gone` once it is reaped. */
  private requireProcess(
    binding: ProcBinding,
    gone: ErrnoCode,
    context?: CallerContext,
  ): ProcfsProcessSnapshot {
    const proc = this.boundProcess(binding, context)
    if (!proc) throw new VfsErrnoError(gone, "Process does not exist")
    if (proc.zombie && !ZOMBIE_TAGS.has(binding.tag)) {
      throw new VfsErrnoError(Errno.ENOENT, "Process image has exited")
    }
    return proc
  }

  private lookupRoot(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    if (bytesEqual(name, NAME_SELF)) {
      const self = this.hooks.selfPid(context)
      if (self === undefined) return undefined
      const target = utf8Encoder.encode(String(self))
      return { inode: this.selfRecord(target), entryVersion: `proc:self:${self}` }
    }
    const system = systemChild(INO_ROOT, name)
    if (system)
      return { inode: this.systemRecord(system), entryVersion: systemEntryVersion(system) }
    const pid = parseDecimalUint(name, 10)
    if (pid === undefined || pid <= 0 || pid > MAX_PROC_PID) return undefined
    const proc = this.hooks.getProcess(pid, { caller: context })
    if (!proc) return undefined
    const ino = encodeProcIno(pid, "dir", 0)
    return {
      inode: this.liveRecord(ino, "dir", proc),
      entryVersion: `proc:pid:${pid}`,
    }
  }

  private lookupSystem(directory: SystemEntry, name: Uint8Array): LookupResult | undefined {
    if (directory.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    }
    const entry = systemChild(directory.ino, name)
    if (!entry) return undefined
    return { inode: this.systemRecord(entry), entryVersion: systemEntryVersion(entry) }
  }

  /**
   * A machine-wide entry: owned by root, size 0 like every generated file, and one link. The only
   * machine-wide directories are sysctl's, which Linux's `proc_sys_make_inode` leaves at one link.
   */
  private systemRecord(entry: SystemEntry): InodeRecord {
    const { ino, kind, mode } = entry
    return this.makeRecord(ino, kind, mode, ROOT_ID, ROOT_ID, 0n, 1n, SYSTEM_VERSION)
  }

  private renderSystemFile(entry: SystemEntry): Uint8Array {
    if (!entry.render) throw new VfsErrnoError(Errno.EINVAL, "Not a readable procfs file")
    return utf8Encoder.encode(entry.render(this.system, this.counters))
  }

  private readonly counters: ProcfsCounters = {
    tasks: () => this.tally(),
    cpuTicks: () => this.hooks.cpuTicks(this.system.cpus),
    loadAverages: () => this.hooks.loadAverages(),
    idleMs: [],
  }

  /** The listed processes as the machine-wide files count them; read only by those that need it. */
  private tally(): ProcfsTally {
    const pids = this.hooks.listPids()
    const { running, tasks } = this.hooks.taskCounts()
    // A listed process whose context the kernel has not seen yet still counts as issued.
    const lastPid = pids.reduce((last, pid) => Math.max(last, pid), this.hooks.lastPid())
    this.lastPidReported = Math.max(this.lastPidReported, lastPid)
    return { processes: tasks, running, lastPid: this.lastPidReported }
  }

  /** `/proc/self`: a plain symlink to the caller's pid, owned by root. */
  private selfRecord(target: Uint8Array): InodeRecord {
    const size = BigInt(target.byteLength)
    return this.makeRecord(INO_SELF, "symlink", 0o777, ROOT_ID, ROOT_ID, size, 1n, 1n)
  }

  private lookupTask(
    proc: ProcfsProcessSnapshot,
    name: Uint8Array,
    alias: number,
    caller: CallerContext,
  ): LookupResult | undefined {
    const tid = parseDecimalUint(name)
    if (tid === undefined || !proc.tids.includes(tid)) return undefined
    const task = tid === alias ? proc : this.hooks.getProcess(tid, { caller })
    if (!task?.tids.includes(alias)) return undefined
    return {
      inode: this.liveRecord(taskDirIno(alias, tid), "dir", task),
      entryVersion: `proc:task:${alias}:${tid}`,
    }
  }

  private lookupPidDir(
    proc: ProcfsProcessSnapshot,
    name: Uint8Array,
    parent: ProcBinding,
  ): LookupResult | undefined {
    const tag = pidEntryTag(proc, name, parent.task)
    if (!tag) return undefined
    const ino = childIno(parent, tag)
    return {
      inode: this.liveRecord(ino, tag, proc),
      entryVersion: `proc:${ino}`,
    }
  }

  private lookupFdDir(
    proc: ProcfsProcessSnapshot,
    name: Uint8Array,
    tid: number,
  ): LookupResult | undefined {
    if (proc.zombie) return undefined
    const fdNum = parseDecimalUint(name, 10)
    if (fdNum === undefined || fdNum > MAX_PROC_FD) return undefined
    const entry = proc.fds.find((item) => item.fd === fdNum)
    if (!entry) return undefined
    const ino = fdIno(tid, entry)
    return {
      inode: this.liveRecord(ino, "fd_entry", proc),
      entryVersion: `proc:${tid}:fd:${fdNum}`,
    }
  }

  /** Task links and the fd count both come from the same live snapshot. */
  private liveRecord(ino: InodeId, tag: ProcTag, proc: ProcfsProcessSnapshot): InodeRecord {
    const shape = ENTRY_SHAPES[tag]
    const entry =
      tag === TASK_DIRECTORY ? { ...shape, nlink: shape.nlink + BigInt(proc.tids.length) } : shape
    const size = tag === "fd_dir" ? BigInt(proc.fds.length) : shape.size
    return this.shapedRecord(ino, entry, proc.uid, proc.gid, proc.image, size)
  }

  private shapedRecord(
    ino: InodeId,
    shape: ProcEntryShape,
    uid: number,
    gid: number,
    version: bigint,
    size = shape.size ?? 0n,
  ): InodeRecord {
    // Like pid_revalidate, refresh the shared inode when a lookup or stat sees new credentials.
    const held = this.held.get(ino)
    if (held && version !== GONE_VERSION) {
      held.uid = uid
      held.gid = gid
    }
    const { kind, nlink, magicLink } = shape
    const mode = typeof shape.mode === "number" ? shape.mode : shape.mode(ino)
    return this.makeRecord(
      ino,
      kind,
      mode,
      uid,
      gid,
      size,
      nlink,
      version,
      magicLink,
      shape !== ENTRY_SHAPES.comm,
    )
  }

  private snapshotRootEntries(): readonly DirectoryEntry[] {
    const self: DirectoryEntry = { name: new Uint8Array(NAME_SELF), ino: INO_SELF, kind: "symlink" }
    const items = [self].concat(systemChildren(INO_ROOT).map(systemDirectoryEntry))
    for (const pid of this.hooks.listPids()) {
      if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PROC_PID) continue
      items.push({
        name: utf8Encoder.encode(String(pid)),
        ino: encodeProcIno(pid, "dir", 0),
        kind: NodeKinds.DIRECTORY,
      })
    }
    items.sort((a, b) => compareBytes(a.name, b.name))
    return items
  }

  private snapshotPidEntries(
    proc: ProcfsProcessSnapshot,
    parent: ProcBinding,
  ): readonly DirectoryEntry[] {
    const entries = PID_ENTRIES.filter(
      (entry) => pidEntryTag(proc, entry.name, parent.task) === entry.tag,
    )
    return entries.map((entry) => ({
      name: new Uint8Array(entry.name),
      ino: childIno(parent, entry.tag),
      kind: entry.kind,
    }))
  }

  private snapshotFdEntries(proc: ProcfsProcessSnapshot, tid: number): readonly DirectoryEntry[] {
    const items: DirectoryEntry[] = []
    for (const entry of proc.fds) {
      if (!Number.isInteger(entry.fd) || entry.fd < 0 || entry.fd > MAX_PROC_FD) continue
      items.push({
        name: utf8Encoder.encode(String(entry.fd)),
        ino: fdIno(tid, entry),
        kind: NodeKinds.SYMLINK,
      })
    }
    items.sort((a, b) => compareBytes(a.name, b.name))
    return items
  }

  private materializeFile(proc: ProcfsProcessSnapshot, binding: ProcBinding): Uint8Array {
    const render = FILE_RENDERS[binding.tag]
    if (!render) throw new VfsErrnoError(Errno.EINVAL, "Not a readable procfs file")
    return render(proc, binding.pid, binding.task)
  }

  private makeRecord(
    ino: InodeId,
    kind: InodeRecord["kind"],
    mode: number,
    uid: number,
    gid: number,
    size: bigint,
    nlink: bigint,
    version: bigint,
    magicLink?: boolean,
    readOnly = true,
  ): InodeRecord {
    return {
      ino,
      dev: this.devId,
      kind,
      mode,
      uid,
      gid,
      nlink,
      size,
      blocks: 0n,
      atimeNs: this.bootTimeNs,
      mtimeNs: this.bootTimeNs,
      ctimeNs: this.bootTimeNs,
      fileIdentity: `${this.volumeId}:${ino.toString(16)}`,
      contentVersion: `proc:c:${version.toString(16)}`,
      metadataVersion: `proc:m:${version.toString(16)}`,
      dirRevision: 1n,
      readOnly,
      inodeSealed: true,
      treeSealed: true,
      ...(magicLink ? { magicLink: true } : {}),
    }
  }
}

/** The entries of `/proc/<pid>`, in name order. */
const PID_ENTRIES: readonly {
  readonly name: Uint8Array
  readonly tag: ProcTag
  readonly kind: DirectoryEntry["kind"]
}[] = [
  { name: NAME_CMDLINE, tag: "cmdline", kind: NodeKinds.FILE },
  { name: NAME_COMM, tag: "comm", kind: NodeKinds.FILE },
  { name: NAME_EXE, tag: "exe", kind: NodeKinds.SYMLINK },
  { name: NAME_FD, tag: "fd_dir", kind: NodeKinds.DIRECTORY },
  { name: NAME_STAT, tag: "stat", kind: NodeKinds.FILE },
  { name: NAME_STATM, tag: "statm", kind: NodeKinds.FILE },
  { name: NAME_STATUS, tag: "status", kind: NodeKinds.FILE },
  { name: NAME_TASK, tag: TASK_DIRECTORY, kind: NodeKinds.DIRECTORY },
]

/** How each generated file renders; links and directories have no render. */
const FILE_RENDERS: Readonly<
  Partial<
    Record<ProcTag, (proc: ProcfsProcessSnapshot, tid: number, nested?: boolean) => Uint8Array>
  >
> = {
  cmdline: (proc) => proc.cmdline,
  status: renderStatus,
  stat: renderStat,
  statm: renderStatm,
  comm: renderComm,
}

const TASK_FILES: ReadonlySet<ProcTag> = new Set(["comm", "stat", "status"])

function taskDirectoryEntry(alias: number, tid: number): DirectoryEntry {
  return {
    name: utf8Encoder.encode(String(tid)),
    ino: taskDirIno(alias, tid),
    kind: NodeKinds.DIRECTORY,
  }
}

function childIno(parent: ProcBinding, tag: ProcTag): InodeId {
  if (parent.task) return TASK_FILE_PREFIX | (BigInt(parent.pid) << TAG_BITS) | PROC_TAG_CODE[tag]
  return encodeProcIno(parent.pid, tag, 0)
}

/** The `/proc/<pid>` entry `name` names for `proc`, if it has that entry now. */
function pidEntryTag(
  proc: ProcfsProcessSnapshot,
  name: Uint8Array,
  task?: boolean,
): ProcTag | undefined {
  const entry = PID_ENTRIES.find((candidate) => bytesEqual(candidate.name, name))
  if (!entry) return undefined
  if (task && !TASK_FILES.has(entry.tag)) return undefined
  if (proc.zombie && !ZOMBIE_TAGS.has(entry.tag)) return undefined
  // A program that has not resolved, or runs from no file, has no `exe` to name.
  if (entry.tag === "exe" && proc.exePath === undefined) return undefined
  return entry.tag
}

/** The lookup cache's version of a machine-wide entry, which never changes. */
function systemEntryVersion(entry: SystemEntry): string {
  return `proc:sys:${entry.ino}`
}

function systemDirectoryEntry(entry: SystemEntry): DirectoryEntry {
  return { name: new Uint8Array(entry.name), ino: entry.ino, kind: entry.kind }
}

function isProcTag(name: string): name is ProcTag {
  return Object.hasOwn(PROC_TAG_CODE, name)
}

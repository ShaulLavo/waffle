import {
  RetainedDirCursorTable,
  bytesEqual,
  compareBytes,
  concatBytes,
  copyBytesFrom,
  parseDecimalUint,
} from "./bytes.js"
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
import type { ProcState } from "../proc/directory/procfs-rows.js"

const utf8Encoder = new TextEncoder()

const NAME_SELF = utf8Encoder.encode("self")
const NAME_CMDLINE = utf8Encoder.encode("cmdline")
const NAME_EXE = utf8Encoder.encode("exe")
const NAME_FD = utf8Encoder.encode("fd")
const NAME_STATUS = utf8Encoder.encode("status")
const STATUS_NAME_FIELD = utf8Encoder.encode("Name:\t")
const BYTE_NEWLINE = 0x0a
const BYTE_BACKSLASH = 0x5c
const BYTE_LETTER_N = 0x6e

export interface ProcfsProcessSnapshot {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly sid: number
  readonly state: ProcState
  /** Exited and not yet reaped: only `status` remains. */
  readonly zombie: boolean
  readonly uid: number
  readonly gid: number
  /** Changes when the process runs a new image; versions its files' contents. */
  readonly image: bigint
  /** The name's bytes as the process set them; `status` escapes them as it prints. */
  readonly comm: Uint8Array
  readonly cmdline: Uint8Array
  /** Absent until the image resolves, or for a program with no file: then there is no `exe`. */
  readonly exePath?: Uint8Array
  readonly fds: readonly { readonly fd: number; readonly label: Uint8Array }[]
}

export interface ProcfsHooks {
  listPids(): readonly number[]
  /** The pid `/proc/self` names for `caller`'s context, or none when it runs for no process. */
  selfPid(caller: CallerContext): number | undefined
  /** One consistent snapshot of `pid`, zombie included, or none once it is reaped. */
  getProcess(pid: number): ProcfsProcessSnapshot | undefined
}

const INO_ROOT = 1n
const INO_SELF = 2n
const MAX_PROC_PID = 0x7fff_ffff
const MAX_PROC_FD = 0x0fff_ffff

type ProcTag = "dir" | "exe" | "status" | "cmdline" | "fd_dir" | "fd_entry"

const PROC_TAGS: readonly ProcTag[] = ["dir", "exe", "status", "cmdline", "fd_dir", "fd_entry"]
const PROC_TAG_CODE: Readonly<Record<ProcTag, bigint>> = {
  dir: 0n,
  exe: 1n,
  status: 2n,
  cmdline: 3n,
  fd_dir: 4n,
  fd_entry: 5n,
}

/**
 * What a `/proc/<pid>` inode names. It binds to the pid, which names one process for its whole
 * life because pids are never reused: an open file outlives exec, as on Linux, and fails once
 * the process is reaped.
 */
interface ProcBinding {
  readonly pid: number
  readonly tag: ProcTag
  readonly fd: number
}

/** The files a zombie keeps; its image, descriptors and directories are gone. */
const ZOMBIE_TAGS: ReadonlySet<ProcTag> = new Set(["dir", "status"])
/**
 * The version an entry reports once its process is gone. Every shown process has a filesystem
 * context, and no context key is 0 (`NO_CONTEXT`), so no live image shares it.
 */
const GONE_VERSION = 0n
/** Linux's `GLOBAL_ROOT_UID`/`GLOBAL_ROOT_GID`: owns `/proc` and every entry whose task is gone. */
const ROOT_ID = 0

/** What an entry is, by its tag: its kind, mode and link count, which outlive its process. */
interface ProcEntryShape {
  readonly kind: InodeRecord["kind"]
  readonly mode: number
  readonly nlink: bigint
  readonly magicLink?: true
}
const ENTRY_SHAPES: Readonly<Record<ProcTag, ProcEntryShape>> = {
  dir: { kind: "directory", mode: 0o555, nlink: 2n },
  fd_dir: { kind: "directory", mode: 0o500, nlink: 2n },
  exe: { kind: "symlink", mode: 0o777, nlink: 1n, magicLink: true },
  // A generated file reports size 0, as on Linux; readers read it to end of file.
  status: { kind: "file", mode: 0o444, nlink: 1n },
  cmdline: { kind: "file", mode: 0o444, nlink: 1n },
  fd_entry: { kind: "symlink", mode: 0o500, nlink: 1n, magicLink: true },
}
/** What a zombie's other files render once its image is gone. */
const EMPTY = new Uint8Array(0)

/** Bijective stateless packing of (pid, fd, tag) into an InodeId (zero map growth). */
function encodeProcIno(pid: number, tag: ProcTag, fd: number): InodeId {
  return (BigInt(pid) << 32n) | (BigInt(fd) << 4n) | PROC_TAG_CODE[tag]
}

function decodeProcIno(ino: InodeId): ProcBinding | undefined {
  if (ino >> 64n !== 0n) return undefined
  const pid = Number((ino >> 32n) & 0xffff_ffffn)
  if (pid <= 0 || pid > MAX_PROC_PID) return undefined
  const fd = Number((ino >> 4n) & 0x0fff_ffffn)
  if (fd > MAX_PROC_FD) return undefined
  const tag = PROC_TAGS[Number(ino & 0xfn)]
  if (!tag || (tag !== "fd_entry" && fd !== 0)) return undefined
  return { pid, tag, fd }
}

let nextProcfsId = 1

/** Read-only virtual /proc filesystem; each `/proc/<pid>` file binds to the pid's lifetime. */
export class ProcfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.PROCFS
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId = INO_ROOT
  readonly readOnlyDriver = true

  private readonly bootTimeNs = BigInt(Date.now()) * 1_000_000n
  private readonly dirCursors = new RetainedDirCursorTable()

  constructor(
    private readonly hooks: ProcfsHooks,
    options: { readonly volumeId?: VolumeId; readonly devId?: bigint } = {},
  ) {
    const seq = nextProcfsId++
    this.volumeId = options.volumeId ?? `procfs-${seq}`
    this.devId = options.devId ?? 0x3000n + BigInt(seq)
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(context, name)
    const binding = this.requireBinding(directory)
    const proc = this.requireProcess(binding, Errno.ENOENT)
    if (binding.tag === "dir") return this.lookupPidDir(proc, name)
    if (binding.tag === "fd_dir") return this.lookupFdDir(proc, name)
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) {
      return this.makeRecord(INO_ROOT, "directory", 0o555, ROOT_ID, ROOT_ID, 0n, 2n, 1n)
    }
    if (inode === INO_SELF) {
      return this.selfRecord(this.requireSelfTarget(context))
    }
    const binding = this.requireBinding(inode)
    // A zombie's open files keep their owner, as Linux's task does until it is reaped.
    const proc = this.hooks.getProcess(binding.pid)
    if (!proc) return this.goneEntry(inode, binding)
    return this.statProcEntry(proc, inode, binding)
  }

  /**
   * An entry an open file still names after its process was reaped. As Linux's `pid_getattr`
   * does once the task is gone, it keeps its kind and mode and reports root ownership and size 0.
   * A path lookup no longer finds it.
   */
  private goneEntry(ino: InodeId, binding: ProcBinding): InodeRecord {
    return this.shapedRecord(ino, ENTRY_SHAPES[binding.tag], ROOT_ID, ROOT_ID, 0n, GONE_VERSION)
  }

  async readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    if (inode === INO_SELF) {
      return { target: this.requireSelfTarget(context), magicLink: false }
    }
    const binding = this.requireBinding(inode)
    const proc = this.requireProcess(binding, Errno.ENOENT)
    if (binding.tag === "exe") {
      if (!proc.exePath) throw new VfsErrnoError(Errno.ENOENT, "Process image has no executable")
      return { target: new Uint8Array(proc.exePath), magicLink: true }
    }
    if (binding.tag === "fd_entry") {
      const fdEntry = proc.fds.find((entry) => entry.fd === binding.fd)
      if (!fdEntry) throw new VfsErrnoError(Errno.ENOENT, "Descriptor does not exist")
      return { target: new Uint8Array(fdEntry.label), magicLink: true }
    }
    throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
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
   * `status` is a Linux `seq_file`, whose `seq_lseek` refuses `SEEK_END`. `cmdline` and the
   * directories use `generic_file_llseek`, which seeks from their size of 0.
   */
  isSequenceFile(inode: InodeId): boolean {
    return decodeProcIno(inode)?.tag === "status"
  }

  /** One whole render of a `/proc/<pid>` file; an open file description keeps it (`seq_file`). */
  async renderFile(_context: CallerContext, inode: InodeId): Promise<Uint8Array> {
    const binding = this.requireBinding(inode)
    // An open file whose process was reaped reads ESRCH, as Linux's proc_single_show does.
    const proc = this.hooks.getProcess(binding.pid)
    if (!proc) throw new VfsErrnoError(Errno.ESRCH, "Process does not exist")
    // A file opened before the exit reads empty, as Linux's cmdline does once the image is gone.
    if (proc.zombie && !ZOMBIE_TAGS.has(binding.tag)) return EMPTY
    return this.materializeFile(proc, binding.tag)
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    if (inode === INO_ROOT) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotRootEntries(),
      }))
    }
    const binding = this.requireBinding(inode)
    // Linux's proc_pident_readdir fails ENOENT once the task is gone; only reads give ESRCH.
    const proc = this.requireProcess(binding, Errno.ENOENT)
    if (binding.tag === "dir") {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotPidEntries(proc),
      }))
    }
    if (binding.tag === "fd_dir") {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotFdEntries(proc),
      }))
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor)
  }

  async apply(_context: CallerContext, _tx: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "procfs is read-only")
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "procfs does not support content revisions")
  }

  releaseRevision(): void {}
  retainOpen(): void {}
  releaseOpen(): void {}

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    if (inode === INO_ROOT) return undefined
    const binding = decodeProcIno(inode)
    if (!binding) return undefined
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

  /** The process `binding` names, failing with `gone` once it is reaped. */
  private requireProcess(binding: ProcBinding, gone: ErrnoCode): ProcfsProcessSnapshot {
    const proc = this.hooks.getProcess(binding.pid)
    if (!proc) throw new VfsErrnoError(gone, "Process does not exist")
    if (proc.zombie && !ZOMBIE_TAGS.has(binding.tag)) {
      throw new VfsErrnoError(Errno.ENOENT, "An exited process keeps only its status")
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
    const pid = parseDecimalUint(name, 10)
    if (pid === undefined || pid <= 0 || pid > MAX_PROC_PID) return undefined
    const proc = this.hooks.getProcess(pid)
    if (!proc) return undefined
    const ino = encodeProcIno(pid, "dir", 0)
    return {
      inode: this.statProcEntry(proc, ino, { pid, tag: "dir", fd: 0 }),
      entryVersion: `proc:pid:${pid}`,
    }
  }

  /** `/proc/self`: a plain symlink to the caller's pid, owned by root. */
  private selfRecord(target: Uint8Array): InodeRecord {
    const size = BigInt(target.byteLength)
    return this.makeRecord(INO_SELF, "symlink", 0o777, ROOT_ID, ROOT_ID, size, 1n, 1n)
  }

  private lookupPidDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const tag = pidEntryTag(proc, name)
    if (!tag) return undefined
    const binding: ProcBinding = { pid: proc.pid, tag, fd: 0 }
    const ino = encodeProcIno(proc.pid, tag, 0)
    return {
      inode: this.statProcEntry(proc, ino, binding),
      entryVersion: `proc:${proc.pid}:${tag}`,
    }
  }

  private lookupFdDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const fdNum = parseDecimalUint(name, 10)
    if (fdNum === undefined || fdNum > MAX_PROC_FD) return undefined
    if (!proc.fds.some((item) => item.fd === fdNum)) return undefined
    const ino = encodeProcIno(proc.pid, "fd_entry", fdNum)
    return {
      inode: this.statProcEntry(proc, ino, { pid: proc.pid, tag: "fd_entry", fd: fdNum }),
      entryVersion: `proc:${proc.pid}:fd:${fdNum}`,
    }
  }

  private statProcEntry(
    proc: ProcfsProcessSnapshot,
    ino: InodeId,
    binding: ProcBinding,
  ): InodeRecord {
    const size = this.entrySize(proc, binding)
    return this.shapedRecord(ino, ENTRY_SHAPES[binding.tag], proc.uid, proc.gid, size, proc.image)
  }

  /**
   * A live entry's size: a link's target length, and 0 for directories and generated files. An
   * open descriptor link whose descriptor has closed, as all of a zombie's have, still stats with
   * size 0, as Linux's `fd/N` inode answers `stat` for as long as it is held.
   */
  private entrySize(proc: ProcfsProcessSnapshot, binding: ProcBinding): bigint {
    if (binding.tag === "exe") return BigInt(proc.exePath?.byteLength ?? 0)
    if (binding.tag !== "fd_entry") return 0n
    const entry = proc.fds.find((item) => item.fd === binding.fd)
    return BigInt(entry?.label.byteLength ?? 0)
  }

  private shapedRecord(
    ino: InodeId,
    shape: ProcEntryShape,
    uid: number,
    gid: number,
    size: bigint,
    version: bigint,
  ): InodeRecord {
    const { kind, mode, nlink, magicLink } = shape
    return this.makeRecord(ino, kind, mode, uid, gid, size, nlink, version, magicLink)
  }

  private snapshotRootEntries(): readonly DirectoryEntry[] {
    const items: DirectoryEntry[] = [
      { name: new Uint8Array(NAME_SELF), ino: INO_SELF, kind: "symlink" },
    ]
    for (const pid of this.hooks.listPids()) {
      if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PROC_PID) continue
      items.push({
        name: utf8Encoder.encode(String(pid)),
        ino: encodeProcIno(pid, "dir", 0),
        kind: NodeKinds.DIRECTORY,
      })
    }
    return items.sort((a, b) => compareBytes(a.name, b.name))
  }

  private snapshotPidEntries(proc: ProcfsProcessSnapshot): readonly DirectoryEntry[] {
    const entries = PID_ENTRIES.filter((entry) => pidEntryTag(proc, entry.name) === entry.tag)
    return entries.map((entry) => ({
      name: new Uint8Array(entry.name),
      ino: encodeProcIno(proc.pid, entry.tag, 0),
      kind: entry.kind,
    }))
  }

  private snapshotFdEntries(proc: ProcfsProcessSnapshot): readonly DirectoryEntry[] {
    const items: DirectoryEntry[] = []
    for (const entry of proc.fds) {
      if (!Number.isInteger(entry.fd) || entry.fd < 0 || entry.fd > MAX_PROC_FD) continue
      items.push({
        name: utf8Encoder.encode(String(entry.fd)),
        ino: encodeProcIno(proc.pid, "fd_entry", entry.fd),
        kind: NodeKinds.SYMLINK,
      })
    }
    return items.sort((a, b) => compareBytes(a.name, b.name))
  }

  private materializeFile(proc: ProcfsProcessSnapshot, tag: ProcTag): Uint8Array {
    if (tag === "cmdline") return proc.cmdline
    if (tag === "status") return renderStatus(proc)
    throw new VfsErrnoError(Errno.EINVAL, "Not a readable procfs file")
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
  { name: NAME_EXE, tag: "exe", kind: NodeKinds.SYMLINK },
  { name: NAME_FD, tag: "fd_dir", kind: NodeKinds.DIRECTORY },
  { name: NAME_STATUS, tag: "status", kind: NodeKinds.FILE },
]

/** The `/proc/<pid>` entry `name` names for `proc`, if it has that entry now. */
function pidEntryTag(proc: ProcfsProcessSnapshot, name: Uint8Array): ProcTag | undefined {
  const entry = PID_ENTRIES.find((candidate) => bytesEqual(candidate.name, name))
  if (!entry) return undefined
  if (proc.zombie && !ZOMBIE_TAGS.has(entry.tag)) return undefined
  // A program that has not resolved, or runs from no file, has no `exe` to name.
  if (entry.tag === "exe" && proc.exePath === undefined) return undefined
  return entry.tag
}

/** Linux's words for each state letter in `status`. */
const STATE_NAMES: Readonly<Record<ProcState, string>> = {
  R: "running",
  S: "sleeping",
  T: "stopped",
  Z: "zombie",
}

function renderStatus(proc: ProcfsProcessSnapshot): Uint8Array {
  const rest =
    `\nState:\t${proc.state} (${STATE_NAMES[proc.state]})\n` +
    `Tgid:\t${proc.pid}\n` +
    `Pid:\t${proc.pid}\n` +
    `PPid:\t${proc.ppid}\n` +
    `Uid:\t${proc.uid}\t${proc.uid}\t${proc.uid}\t${proc.uid}\n` +
    `Gid:\t${proc.gid}\t${proc.gid}\t${proc.gid}\t${proc.gid}\n` +
    `NSpgid:\t${proc.pgid}\n` +
    `NSsid:\t${proc.sid}\n`
  return concatBytes([STATUS_NAME_FIELD, escapeComm(proc.comm), utf8Encoder.encode(rest)])
}

/**
 * `comm` as Linux's `proc_task_name` prints it: a newline as `\n` and a backslash as `\\`, so
 * a name can never start a line of its own, and every other byte raw.
 */
function escapeComm(comm: Uint8Array): Uint8Array {
  const out: number[] = []
  for (const byte of comm) {
    if (byte === BYTE_NEWLINE) out.push(BYTE_BACKSLASH, BYTE_LETTER_N)
    else if (byte === BYTE_BACKSLASH) out.push(BYTE_BACKSLASH, BYTE_BACKSLASH)
    else out.push(byte)
  }
  return Uint8Array.from(out)
}

import {
  RetainedDirCursorTable,
  bytesEqual,
  compareBytes,
  concatBytes,
  parseDecimalUint,
} from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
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
} from "./types.js";
import { NodeKinds } from "../core/node-kinds.js";

const utf8Encoder = new TextEncoder();

const NAME_SELF = utf8Encoder.encode("self");
const NAME_CMDLINE = utf8Encoder.encode("cmdline");
const NAME_EXE = utf8Encoder.encode("exe");
const NAME_FD = utf8Encoder.encode("fd");
const NAME_STATUS = utf8Encoder.encode("status");
const STATUS_NAME_FIELD = utf8Encoder.encode("Name:\t");
const BYTE_NEWLINE = 0x0a;
const BYTE_BACKSLASH = 0x5c;
const BYTE_LETTER_N = 0x6e;

export interface ProcfsProcessSnapshot {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly gid: number;
  readonly alive: boolean;
  readonly generation: bigint;
  /** The name's bytes as the process set them; `status` escapes them as it prints. */
  readonly comm: Uint8Array;
  readonly cmdline: Uint8Array;
  /** Absent until the image resolves, or for a program with no file: then there is no `exe`. */
  readonly exePath?: Uint8Array;
  readonly fds: readonly { readonly fd: number; readonly label: Uint8Array }[];
}

export interface ProcfsHooks {
  listPids(): readonly number[];
  /** The pid `/proc/self` names for `caller`'s context, or none when it runs for no process. */
  selfPid(caller: CallerContext): number | undefined;
  getProcess(pid: number): ProcfsProcessSnapshot | undefined;
}

const INO_ROOT = 1n;
const INO_SELF = 2n;
const MAX_PROC_PID = 0x7fff_ffff;
const MAX_PROC_FD = 0x0fff_ffff;

type ProcTag = "dir" | "exe" | "status" | "cmdline" | "fd_dir" | "fd_entry";

const PROC_TAGS: readonly ProcTag[] = ["dir", "exe", "status", "cmdline", "fd_dir", "fd_entry"];
const PROC_TAG_CODE: Readonly<Record<ProcTag, bigint>> = {
  dir: 0n,
  exe: 1n,
  status: 2n,
  cmdline: 3n,
  fd_dir: 4n,
  fd_entry: 5n,
};

interface ProcBinding {
  readonly pid: number;
  readonly generation: bigint;
  readonly tag: ProcTag;
  readonly fd: number;
}

function requireProcGeneration(proc: ProcfsProcessSnapshot): bigint {
  if (typeof proc.generation !== "bigint" || proc.generation <= 0n) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "Procfs process snapshot requires positive bigint generation",
    );
  }
  return proc.generation;
}

/** Bijective stateless packing of (generation, pid, fd, tag) into an InodeId (zero map growth). */
function encodeProcIno(pid: number, generation: bigint, tag: ProcTag, fd: number): InodeId {
  return (generation << 64n) | (BigInt(pid) << 32n) | (BigInt(fd) << 4n) | PROC_TAG_CODE[tag];
}

function decodeProcIno(ino: InodeId): ProcBinding | undefined {
  const generation = ino >> 64n;
  if (generation <= 0n) return undefined;
  const pid = Number((ino >> 32n) & 0xffff_ffffn);
  if (pid <= 0 || pid > MAX_PROC_PID) return undefined;
  const fd = Number((ino >> 4n) & 0x0fff_ffffn);
  if (fd > MAX_PROC_FD) return undefined;
  const tag = PROC_TAGS[Number(ino & 0xfn)];
  if (!tag || (tag !== "fd_entry" && fd !== 0)) return undefined;
  return { pid, generation, tag, fd };
}

let nextProcfsId = 1;

/** Read-only virtual /proc filesystem with generation-bound process identity (Spec Section 4.3). */
export class ProcfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.PROCFS;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = INO_ROOT;
  readonly readOnlyDriver = true;

  private readonly bootTimeNs = BigInt(Date.now()) * 1_000_000n;
  private readonly dirCursors = new RetainedDirCursorTable();

  constructor(
    private readonly hooks: ProcfsHooks,
    options: { readonly volumeId?: VolumeId; readonly devId?: bigint } = {},
  ) {
    const seq = nextProcfsId++;
    this.volumeId = options.volumeId ?? `procfs-${seq}`;
    this.devId = options.devId ?? 0x3000n + BigInt(seq);
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(context, name);
    const binding = this.requireBinding(directory);
    const proc = this.requireLiveProcess(binding.pid, binding.generation);
    if (binding.tag === "dir") return this.lookupPidDir(proc, name);
    if (binding.tag === "fd_dir") return this.lookupFdDir(proc, name);
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) {
      return this.makeRecord(INO_ROOT, "directory", 0o555, 0, 0, 0n, 2n, 1n);
    }
    if (inode === INO_SELF) {
      const target = this.requireSelfTarget(context);
      return this.makeRecord(INO_SELF, "symlink", 0o777, 0, 0, BigInt(target.byteLength), 1n, 1n);
    }
    const binding = this.requireBinding(inode);
    const proc = this.requireLiveProcess(binding.pid, binding.generation);
    return this.statProcEntry(proc, inode, binding);
  }

  async readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    if (inode === INO_SELF) {
      return { target: this.requireSelfTarget(context), magicLink: false };
    }
    const binding = this.requireBinding(inode);
    const proc = this.requireLiveProcess(binding.pid, binding.generation);
    if (binding.tag === "exe") {
      if (!proc.exePath) throw new VfsErrnoError(Errno.ENOENT, "Process image has no executable");
      return { target: new Uint8Array(proc.exePath), magicLink: true };
    }
    if (binding.tag === "fd_entry") {
      const fdEntry = proc.fds.find((entry) => entry.fd === binding.fd);
      if (!fdEntry) throw new VfsErrnoError(Errno.ENOENT, "Descriptor does not exist");
      return { target: new Uint8Array(fdEntry.label), magicLink: true };
    }
    throw new VfsErrnoError(Errno.EINVAL, "Not a symlink");
  }

  async readPages(): Promise<readonly Uint8Array[]> {
    throw new VfsErrnoError(Errno.ENOTSUP, "procfs does not support page leases");
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset");
    const binding = this.requireBinding(inode);
    const proc = this.requireLiveProcess(binding.pid, binding.generation);
    const bytes = this.materializeFile(proc, binding.tag);
    if (offset >= BigInt(bytes.byteLength) || into.byteLength === 0) return 0;
    const start = Number(offset);
    const count = Math.min(into.byteLength, bytes.byteLength - start);
    into.set(bytes.subarray(start, start + count), 0);
    return count;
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
      }));
    }
    const binding = this.requireBinding(inode);
    const proc = this.requireLiveProcess(binding.pid, binding.generation);
    const gen = requireProcGeneration(proc);
    if (binding.tag === "dir") {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: [
          {
            name: new Uint8Array(NAME_CMDLINE),
            ino: this.internIno(proc.pid, gen, "cmdline", 0),
            kind: NodeKinds.FILE,
          },
          ...(proc.exePath === undefined
            ? []
            : [
                {
                  name: new Uint8Array(NAME_EXE),
                  ino: this.internIno(proc.pid, gen, "exe", 0),
                  kind: NodeKinds.SYMLINK,
                },
              ]),
          {
            name: new Uint8Array(NAME_FD),
            ino: this.internIno(proc.pid, gen, "fd_dir", 0),
            kind: NodeKinds.DIRECTORY,
          },
          {
            name: new Uint8Array(NAME_STATUS),
            ino: this.internIno(proc.pid, gen, "status", 0),
            kind: NodeKinds.FILE,
          },
        ],
      }));
    }
    if (binding.tag === "fd_dir") {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: this.snapshotFdEntries(proc),
      }));
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor);
  }

  async apply(_context: CallerContext, _tx: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "procfs is read-only");
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation };
  }

  async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "procfs does not support content revisions");
  }

  releaseRevision(): void {}
  retainOpen(): void {}
  releaseOpen(): void {}

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    if (inode === INO_ROOT) return undefined;
    const binding = decodeProcIno(inode);
    if (!binding) return undefined;
    if (binding.tag === "dir") {
      return { parent: INO_ROOT, name: utf8Encoder.encode(String(binding.pid)) };
    }
    if (binding.tag === "fd_dir") {
      return {
        parent: encodeProcIno(binding.pid, binding.generation, "dir", 0),
        name: new Uint8Array(NAME_FD),
      };
    }
    return undefined;
  }

  async getParentLinks(): Promise<{
    readonly links: readonly ParentLink[];
    readonly truncated: boolean;
  }> {
    return { links: [], truncated: false };
  }

  async release(): Promise<void> {
    this.dirCursors.clear();
  }

  private internIno(pid: number, generation: bigint, tag: ProcTag, fd: number): InodeId {
    return encodeProcIno(pid, generation, tag, fd);
  }

  /** `/proc/self`'s target for `context`; a caller that runs for no process has none. */
  private requireSelfTarget(context: CallerContext): Uint8Array {
    const self = this.hooks.selfPid(context);
    if (self === undefined) throw new VfsErrnoError(Errno.ENOENT, "No process for /proc/self");
    return utf8Encoder.encode(String(self));
  }

  private requireBinding(ino: InodeId): ProcBinding {
    const binding = decodeProcIno(ino);
    if (!binding) throw new VfsErrnoError(Errno.ENOENT, "Unknown procfs inode");
    return binding;
  }

  private lookupRoot(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    if (bytesEqual(name, NAME_SELF)) {
      const self = this.hooks.selfPid(context);
      if (self === undefined) return undefined;
      const target = utf8Encoder.encode(String(self));
      return {
        inode: this.makeRecord(INO_SELF, "symlink", 0o777, 0, 0, BigInt(target.byteLength), 1n, 1n),
        entryVersion: `proc:self:${self}`,
      };
    }
    const pid = parseDecimalUint(name, 10);
    if (pid === undefined || pid <= 0 || pid > MAX_PROC_PID) return undefined;
    const proc = this.hooks.getProcess(pid);
    if (!proc || !proc.alive) return undefined;
    const gen = requireProcGeneration(proc);
    const ino = this.internIno(pid, gen, "dir", 0);
    return {
      inode: this.makeRecord(ino, "directory", 0o555, proc.uid, proc.gid, 0n, 2n, gen),
      entryVersion: `proc:pid:${pid}:${gen.toString(16)}`,
    };
  }

  private lookupPidDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const gen = requireProcGeneration(proc);
    let tag: ProcTag | undefined;
    // A program that has not resolved, or runs from no file, has no `exe` to name.
    if (bytesEqual(name, NAME_EXE)) tag = proc.exePath === undefined ? undefined : "exe";
    else if (bytesEqual(name, NAME_STATUS)) tag = "status";
    else if (bytesEqual(name, NAME_CMDLINE)) tag = "cmdline";
    else if (bytesEqual(name, NAME_FD)) tag = "fd_dir";
    if (!tag) return undefined;
    const ino = this.internIno(proc.pid, gen, tag, 0);
    return {
      inode: this.statProcEntry(proc, ino, { pid: proc.pid, generation: gen, tag, fd: 0 }),
      entryVersion: `proc:${proc.pid}:${gen.toString(16)}:${tag}`,
    };
  }

  private lookupFdDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const fdNum = parseDecimalUint(name, 10);
    if (fdNum === undefined || fdNum > MAX_PROC_FD) return undefined;
    const entry = proc.fds.find((item) => item.fd === fdNum);
    if (!entry) return undefined;
    const gen = requireProcGeneration(proc);
    const ino = this.internIno(proc.pid, gen, "fd_entry", fdNum);
    return {
      inode: this.makeRecord(
        ino,
        "symlink",
        0o500,
        proc.uid,
        proc.gid,
        BigInt(entry.label.byteLength),
        1n,
        gen,
        true,
      ),
      entryVersion: `proc:${proc.pid}:${gen.toString(16)}:fd:${fdNum}`,
    };
  }

  private statProcEntry(
    proc: ProcfsProcessSnapshot,
    ino: InodeId,
    binding: ProcBinding,
  ): InodeRecord {
    const gen = binding.generation;
    if (binding.tag === "dir") {
      return this.makeRecord(ino, "directory", 0o555, proc.uid, proc.gid, 0n, 2n, gen);
    }
    if (binding.tag === "fd_dir") {
      return this.makeRecord(ino, "directory", 0o500, proc.uid, proc.gid, 0n, 2n, gen);
    }
    if (binding.tag === "exe") {
      return this.makeRecord(
        ino,
        "symlink",
        0o777,
        proc.uid,
        proc.gid,
        BigInt(proc.exePath?.byteLength ?? 0),
        1n,
        gen,
        true,
      );
    }
    if (binding.tag === "status" || binding.tag === "cmdline") {
      const bytes = this.materializeFile(proc, binding.tag);
      return this.makeRecord(
        ino,
        "file",
        0o444,
        proc.uid,
        proc.gid,
        BigInt(bytes.byteLength),
        1n,
        gen,
      );
    }
    const entry = proc.fds.find((item) => item.fd === binding.fd);
    if (!entry) throw new VfsErrnoError(Errno.ENOENT, "Descriptor does not exist");
    return this.makeRecord(
      ino,
      "symlink",
      0o500,
      proc.uid,
      proc.gid,
      BigInt(entry.label.byteLength),
      1n,
      gen,
      true,
    );
  }

  private snapshotRootEntries(): readonly DirectoryEntry[] {
    const items: DirectoryEntry[] = [
      { name: new Uint8Array(NAME_SELF), ino: INO_SELF, kind: "symlink" },
    ];
    for (const pid of this.hooks.listPids()) {
      if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PROC_PID) continue;
      const proc = this.hooks.getProcess(pid);
      if (!proc || !proc.alive) continue;
      items.push({
        name: utf8Encoder.encode(String(pid)),
        ino: this.internIno(pid, requireProcGeneration(proc), "dir", 0),
        kind: NodeKinds.DIRECTORY,
      });
    }
    return items.sort((a, b) => compareBytes(a.name, b.name));
  }

  private snapshotFdEntries(proc: ProcfsProcessSnapshot): readonly DirectoryEntry[] {
    const gen = requireProcGeneration(proc);
    const items: DirectoryEntry[] = [];
    for (const entry of proc.fds) {
      if (!Number.isInteger(entry.fd) || entry.fd < 0 || entry.fd > MAX_PROC_FD) continue;
      items.push({
        name: utf8Encoder.encode(String(entry.fd)),
        ino: this.internIno(proc.pid, gen, "fd_entry", entry.fd),
        kind: NodeKinds.SYMLINK,
      });
    }
    return items.sort((a, b) => compareBytes(a.name, b.name));
  }

  private materializeFile(proc: ProcfsProcessSnapshot, tag: ProcTag): Uint8Array {
    if (tag === "cmdline") return proc.cmdline;
    if (tag === "status") {
      const rest =
        `\nPid:\t${proc.pid}\n` +
        `PPid:\t${proc.ppid}\n` +
        `Uid:\t${proc.uid}\n` +
        `Gid:\t${proc.gid}\n`;
      return concatBytes([STATUS_NAME_FIELD, escapeComm(proc.comm), utf8Encoder.encode(rest)]);
    }
    throw new VfsErrnoError(Errno.EINVAL, "Not a readable procfs file");
  }

  private requireLiveProcess(pid: number, generation: bigint): ProcfsProcessSnapshot {
    const proc = this.hooks.getProcess(pid);
    if (!proc || !proc.alive || requireProcGeneration(proc) !== generation) {
      throw new VfsErrnoError(Errno.ENOENT, "Process does not exist");
    }
    return proc;
  }

  private makeRecord(
    ino: InodeId,
    kind: InodeRecord["kind"],
    mode: number,
    uid: number,
    gid: number,
    size: bigint,
    nlink: bigint,
    generation: bigint,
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
      fileIdentity: `${this.volumeId}:${ino.toString(16)}:${generation.toString(16)}`,
      contentVersion: `proc:c:${generation.toString(16)}`,
      metadataVersion: `proc:m:${generation.toString(16)}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: true,
      ...(magicLink ? { magicLink: true } : {}),
    };
  }
}

/**
 * `comm` as Linux's `proc_task_name` prints it: a newline as `\n` and a backslash as `\\`, so
 * a name can never start a line of its own, and every other byte raw.
 */
function escapeComm(comm: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const byte of comm) {
    if (byte === BYTE_NEWLINE) out.push(BYTE_BACKSLASH, BYTE_LETTER_N);
    else if (byte === BYTE_BACKSLASH) out.push(BYTE_BACKSLASH, BYTE_BACKSLASH);
    else out.push(byte);
  }
  return Uint8Array.from(out);
}

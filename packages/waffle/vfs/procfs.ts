import { parseDecimalUint, sliceDirectoryPage } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import type {
  AppliedMutation,
  CallerContext,
  ContentRoot,
  DirectoryCursor,
  DirectoryEntry,
  DirectoryPage,
  FilesystemDriver,
  InodeId,
  InodeRecord,
  LookupResult,
  MountId,
  ParentLink,
  PreparedMutation,
  ReadlinkResult,
  SyncResult,
  VolumeId,
} from "./types.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface ProcfsProcessSnapshot {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly gid: number;
  readonly alive: boolean;
  readonly comm: string;
  readonly cmdline: Uint8Array;
  readonly exePath: Uint8Array;
  readonly exeTarget?: { readonly mountId: MountId; readonly inode: InodeId };
  readonly fds: readonly { readonly fd: number; readonly label: Uint8Array }[];
}

export interface ProcfsHooks {
  listPids(): readonly number[];
  getProcess(pid: number): ProcfsProcessSnapshot | undefined;
}

// Synthetic inode encoding for procfs:
// 1n: /proc root
// 2n: /proc/self symlink
// (pid << 16n) | subId:
//   subId 0: /proc/<pid> dir
//   subId 1: /proc/<pid>/exe magic link
//   subId 2: /proc/<pid>/status file
//   subId 3: /proc/<pid>/cmdline file
//   subId 4: /proc/<pid>/fd dir
//   subId (0x100 + fd): /proc/<pid>/fd/<n> magic link
const INO_ROOT = 1n;
const INO_SELF = 2n;
const SUB_DIR = 0n;
const SUB_EXE = 1n;
const SUB_STATUS = 2n;
const SUB_CMDLINE = 3n;
const SUB_FD_DIR = 4n;
const SUB_FD_BASE = 0x100n;

function encodeProcIno(pid: number, sub: bigint): InodeId {
  return (BigInt(pid) << 16n) | sub;
}

function decodeProcIno(ino: InodeId): { readonly pid: number; readonly sub: bigint } {
  return { pid: Number(ino >> 16n), sub: ino & 0xffffn };
}

/** Read-only virtual /proc filesystem over canonical kernel process metadata (Spec Section 4.3). */
export class ProcfsDriver implements FilesystemDriver {
  readonly kind = "procfs" as const;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = INO_ROOT;
  readonly readOnlyDriver = true;

  private readonly bootTimeNs = BigInt(Date.now()) * 1_000_000n;

  constructor(
    private readonly hooks: ProcfsHooks,
    options: { readonly volumeId?: VolumeId; readonly devId?: bigint } = {},
  ) {
    this.volumeId = options.volumeId ?? "procfs";
    this.devId = options.devId ?? 2n;
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(context, name);
    const { pid, sub } = decodeProcIno(directory);
    const proc = this.requireAliveProcess(pid);
    if (sub === SUB_DIR) return this.lookupPidDir(proc, name);
    if (sub === SUB_FD_DIR) return this.lookupFdDir(proc, name);
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) {
      return this.makeRecord(INO_ROOT, "directory", 0o555, 0, 0, 0n, 2n);
    }
    if (inode === INO_SELF) {
      const target = utf8Encoder.encode(String(context.pid));
      return this.makeRecord(INO_SELF, "symlink", 0o777, 0, 0, BigInt(target.byteLength), 1n);
    }
    const { pid, sub } = decodeProcIno(inode);
    const proc = this.requireAliveProcess(pid);
    return this.statProcSub(proc, inode, sub);
  }

  async readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    if (inode === INO_SELF) {
      return { target: utf8Encoder.encode(String(context.pid)), magicLink: false };
    }
    const { pid, sub } = decodeProcIno(inode);
    const proc = this.requireAliveProcess(pid);
    if (sub === SUB_EXE) {
      return {
        target: new Uint8Array(proc.exePath),
        magicLink: true,
        directTarget: proc.exeTarget,
      };
    }
    if (sub >= SUB_FD_BASE) {
      const fdNum = Number(sub - SUB_FD_BASE);
      const fdEntry = proc.fds.find((entry) => entry.fd === fdNum);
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
    const { pid, sub } = decodeProcIno(inode);
    const proc = this.requireAliveProcess(pid);
    const bytes = this.materializeFile(proc, sub);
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
    return sliceDirectoryPage(this.listDirectoryEntries(inode), cursor, limit);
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
    const { pid, sub } = decodeProcIno(inode);
    if (sub === SUB_DIR) return { parent: INO_ROOT, name: utf8Encoder.encode(String(pid)) };
    if (sub === SUB_FD_DIR)
      return { parent: encodeProcIno(pid, SUB_DIR), name: utf8Encoder.encode("fd") };
    return undefined;
  }

  async getParentLinks(): Promise<readonly ParentLink[]> {
    return [];
  }

  async release(): Promise<void> {}

  private lookupRoot(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    const text = utf8Decoder.decode(name);
    if (text === "self") {
      const target = utf8Encoder.encode(String(context.pid));
      return {
        inode: this.makeRecord(INO_SELF, "symlink", 0o777, 0, 0, BigInt(target.byteLength), 1n),
        entryVersion: `proc:self:${context.pid}`,
      };
    }
    const pid = parseDecimalUint(name, 10);
    if (pid === undefined || pid <= 0) return undefined;
    const proc = this.hooks.getProcess(pid);
    if (!proc || !proc.alive) return undefined;
    return {
      inode: this.makeRecord(
        encodeProcIno(pid, SUB_DIR),
        "directory",
        0o555,
        proc.uid,
        proc.gid,
        0n,
        2n,
      ),
      entryVersion: `proc:pid:${pid}`,
    };
  }

  private lookupPidDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const text = utf8Decoder.decode(name);
    if (text === "exe") {
      const ino = encodeProcIno(proc.pid, SUB_EXE);
      return {
        inode: this.statProcSub(proc, ino, SUB_EXE),
        entryVersion: `proc:${proc.pid}:exe`,
      };
    }
    if (text === "status") {
      const ino = encodeProcIno(proc.pid, SUB_STATUS);
      return {
        inode: this.statProcSub(proc, ino, SUB_STATUS),
        entryVersion: `proc:${proc.pid}:status`,
      };
    }
    if (text === "cmdline") {
      const ino = encodeProcIno(proc.pid, SUB_CMDLINE);
      return {
        inode: this.statProcSub(proc, ino, SUB_CMDLINE),
        entryVersion: `proc:${proc.pid}:cmdline`,
      };
    }
    if (text === "fd") {
      const ino = encodeProcIno(proc.pid, SUB_FD_DIR);
      return {
        inode: this.statProcSub(proc, ino, SUB_FD_DIR),
        entryVersion: `proc:${proc.pid}:fd`,
      };
    }
    return undefined;
  }

  private lookupFdDir(proc: ProcfsProcessSnapshot, name: Uint8Array): LookupResult | undefined {
    const fdNum = parseDecimalUint(name, 10);
    if (fdNum === undefined) return undefined;
    const entry = proc.fds.find((item) => item.fd === fdNum);
    if (!entry) return undefined;
    const ino = encodeProcIno(proc.pid, SUB_FD_BASE + BigInt(fdNum));
    return {
      inode: this.makeRecord(
        ino,
        "symlink",
        0o500,
        proc.uid,
        proc.gid,
        BigInt(entry.label.byteLength),
        1n,
        true,
      ),
      entryVersion: `proc:${proc.pid}:fd:${fdNum}`,
    };
  }

  private statProcSub(proc: ProcfsProcessSnapshot, ino: InodeId, sub: bigint): InodeRecord {
    if (sub === SUB_DIR) {
      return this.makeRecord(ino, "directory", 0o555, proc.uid, proc.gid, 0n, 2n);
    }
    if (sub === SUB_FD_DIR) {
      return this.makeRecord(ino, "directory", 0o500, proc.uid, proc.gid, 0n, 2n);
    }
    if (sub === SUB_EXE) {
      return this.makeRecord(
        ino,
        "symlink",
        0o777,
        proc.uid,
        proc.gid,
        BigInt(proc.exePath.byteLength),
        1n,
        true,
      );
    }
    if (sub === SUB_STATUS || sub === SUB_CMDLINE) {
      const bytes = this.materializeFile(proc, sub);
      return this.makeRecord(ino, "file", 0o444, proc.uid, proc.gid, BigInt(bytes.byteLength), 1n);
    }
    if (sub >= SUB_FD_BASE) {
      const fdNum = Number(sub - SUB_FD_BASE);
      const entry = proc.fds.find((item) => item.fd === fdNum);
      if (!entry) throw new VfsErrnoError(Errno.ENOENT, "Descriptor does not exist");
      return this.makeRecord(
        ino,
        "symlink",
        0o500,
        proc.uid,
        proc.gid,
        BigInt(entry.label.byteLength),
        1n,
        true,
      );
    }
    throw new VfsErrnoError(Errno.ENOENT, "Unknown proc entry");
  }

  private materializeFile(proc: ProcfsProcessSnapshot, sub: bigint): Uint8Array {
    if (sub === SUB_CMDLINE) return proc.cmdline;
    if (sub === SUB_STATUS) {
      const text = `Name:\t${proc.comm}\nPid:\t${proc.pid}\nPPid:\t${proc.ppid}\nUid:\t${proc.uid}\nGid:\t${proc.gid}\n`;
      return utf8Encoder.encode(text);
    }
    throw new VfsErrnoError(Errno.EISDIR, "Not a readable proc file");
  }

  private listDirectoryEntries(inode: InodeId): DirectoryEntry[] {
    if (inode === INO_ROOT) {
      const entries: DirectoryEntry[] = [
        { name: utf8Encoder.encode("self"), ino: INO_SELF, kind: "symlink" },
      ];
      for (const pid of this.hooks.listPids()) {
        const proc = this.hooks.getProcess(pid);
        if (!proc || !proc.alive) continue;
        entries.push({
          name: utf8Encoder.encode(String(pid)),
          ino: encodeProcIno(pid, SUB_DIR),
          kind: "directory",
        });
      }
      return entries;
    }
    const { pid, sub } = decodeProcIno(inode);
    const proc = this.requireAliveProcess(pid);
    if (sub === SUB_DIR) {
      return [
        { name: utf8Encoder.encode("cmdline"), ino: encodeProcIno(pid, SUB_CMDLINE), kind: "file" },
        { name: utf8Encoder.encode("exe"), ino: encodeProcIno(pid, SUB_EXE), kind: "symlink" },
        { name: utf8Encoder.encode("fd"), ino: encodeProcIno(pid, SUB_FD_DIR), kind: "directory" },
        { name: utf8Encoder.encode("status"), ino: encodeProcIno(pid, SUB_STATUS), kind: "file" },
      ];
    }
    if (sub === SUB_FD_DIR) {
      return proc.fds.map((entry) => ({
        name: utf8Encoder.encode(String(entry.fd)),
        ino: encodeProcIno(pid, SUB_FD_BASE + BigInt(entry.fd)),
        kind: "symlink" as const,
      }));
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  private requireAliveProcess(pid: number): ProcfsProcessSnapshot {
    const proc = this.hooks.getProcess(pid);
    if (!proc || !proc.alive) throw new VfsErrnoError(Errno.ENOENT, "Process does not exist");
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
    magicLink = false,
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
      contentVersion: `proc:c:${ino.toString(16)}`,
      metadataVersion: `proc:m:${ino.toString(16)}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: kind === "directory",
      magicLink,
    };
  }
}

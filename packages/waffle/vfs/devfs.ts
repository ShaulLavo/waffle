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
  ParentLink,
  PreparedMutation,
  ReadlinkResult,
  SyncResult,
  VolumeId,
} from "./types.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const MAX_CRYPTO_CHUNK = 65_536;

export interface DevfsPtyHandle {
  readonly id: number;
  read(into: Uint8Array): Promise<number>;
  write(bytes: Uint8Array): Promise<number>;
  close(): Promise<void>;
}

export interface DevfsHooks {
  listPtsIds?(): readonly number[];
  openPtmx?(context: CallerContext): Promise<DevfsPtyHandle>;
  openPts?(context: CallerContext, ptsId: number): Promise<DevfsPtyHandle>;
}

const INO_ROOT = 1n;
const INO_NULL = 2n;
const INO_ZERO = 3n;
const INO_URANDOM = 4n;
const INO_PTMX = 5n;
const INO_PTS_DIR = 6n;
const INO_PTS_BASE = 1000n;

/** Virtual /dev filesystem: null, zero, urandom, and ptmx/pts hooks (Spec Section 4.3). */
export class DevfsDriver implements FilesystemDriver {
  readonly kind = "devfs" as const;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = INO_ROOT;
  readonly readOnlyDriver = true;

  private readonly bootTimeNs = BigInt(Date.now()) * 1_000_000n;
  private readonly hooks: DevfsHooks;

  constructor(
    options: {
      readonly volumeId?: VolumeId;
      readonly devId?: bigint;
      readonly hooks?: DevfsHooks;
    } = {},
  ) {
    this.volumeId = options.volumeId ?? "devfs";
    this.devId = options.devId ?? 3n;
    this.hooks = options.hooks ?? {};
  }

  async lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(name);
    if (directory === INO_PTS_DIR) return this.lookupPts(name);
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  async getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) return this.makeRecord(INO_ROOT, "directory", 0o755, 3n);
    if (inode === INO_PTS_DIR) return this.makeRecord(INO_PTS_DIR, "directory", 0o755, 2n);
    if (inode === INO_NULL) return this.makeRecord(INO_NULL, "device", 0o666, 1n, "null");
    if (inode === INO_ZERO) return this.makeRecord(INO_ZERO, "device", 0o666, 1n, "zero");
    if (inode === INO_URANDOM) return this.makeRecord(INO_URANDOM, "device", 0o666, 1n, "urandom");
    if (inode === INO_PTMX) return this.makeRecord(INO_PTMX, "device", 0o666, 1n, "ptmx");
    if (inode >= INO_PTS_BASE) {
      const ptsId = Number(inode - INO_PTS_BASE);
      const ids = this.hooks.listPtsIds?.() ?? [];
      if (!ids.includes(ptsId)) throw new VfsErrnoError(Errno.ENOENT, "PTY slave does not exist");
      return this.makeRecord(inode, "device", 0o620, 1n, `pts/${ptsId}`);
    }
    throw new VfsErrnoError(Errno.ENOENT, "Unknown device inode");
  }

  async readlink(): Promise<ReadlinkResult> {
    throw new VfsErrnoError(Errno.EINVAL, "Not a symlink");
  }

  async readPages(): Promise<readonly Uint8Array[]> {
    throw new VfsErrnoError(Errno.ENOTSUP, "devfs does not support page leases");
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    _offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    if (inode === INO_NULL) return 0;
    if (inode === INO_ZERO) {
      into.fill(0);
      return into.byteLength;
    }
    if (inode === INO_URANDOM) {
      fillRandomBounded(into);
      return into.byteLength;
    }
    throw new VfsErrnoError(Errno.EINVAL, "Device requires open resource handle");
  }

  async writeDevice(_context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number> {
    if (inode === INO_NULL || inode === INO_ZERO) return bytes.byteLength;
    if (inode === INO_URANDOM) return bytes.byteLength;
    throw new VfsErrnoError(Errno.EINVAL, "Device requires open resource handle");
  }

  async openDeviceResource(
    context: CallerContext,
    inode: InodeId,
  ): Promise<DevfsPtyHandle | undefined> {
    if (inode === INO_PTMX) {
      if (!this.hooks.openPtmx) throw new VfsErrnoError(Errno.ENODEV, "PTY allocator not wired");
      return this.hooks.openPtmx(context);
    }
    if (inode >= INO_PTS_BASE) {
      if (!this.hooks.openPts) throw new VfsErrnoError(Errno.ENODEV, "PTY allocator not wired");
      return this.hooks.openPts(context, Number(inode - INO_PTS_BASE));
    }
    return undefined;
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    return sliceDirectoryPage(this.listEntries(inode), cursor, limit);
  }

  async apply(_context: CallerContext, _tx: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "devfs namespace is managed by the kernel");
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation };
  }

  async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "devfs does not support content revisions");
  }

  releaseRevision(): void {}
  retainOpen(): void {}
  releaseOpen(): void {}

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    if (inode === INO_PTS_DIR) return { parent: INO_ROOT, name: utf8Encoder.encode("pts") };
    return undefined;
  }

  async getParentLinks(): Promise<readonly ParentLink[]> {
    return [];
  }

  async release(): Promise<void> {}

  private lookupRoot(name: Uint8Array): LookupResult | undefined {
    const text = utf8Decoder.decode(name);
    if (text === "null")
      return {
        inode: this.makeRecord(INO_NULL, "device", 0o666, 1n, "null"),
        entryVersion: "dev:null",
      };
    if (text === "zero")
      return {
        inode: this.makeRecord(INO_ZERO, "device", 0o666, 1n, "zero"),
        entryVersion: "dev:zero",
      };
    if (text === "urandom")
      return {
        inode: this.makeRecord(INO_URANDOM, "device", 0o666, 1n, "urandom"),
        entryVersion: "dev:urandom",
      };
    if (text === "ptmx")
      return {
        inode: this.makeRecord(INO_PTMX, "device", 0o666, 1n, "ptmx"),
        entryVersion: "dev:ptmx",
      };
    if (text === "pts")
      return {
        inode: this.makeRecord(INO_PTS_DIR, "directory", 0o755, 2n),
        entryVersion: "dev:pts",
      };
    return undefined;
  }

  private lookupPts(name: Uint8Array): LookupResult | undefined {
    const ptsId = parseDecimalUint(name, 6);
    if (ptsId === undefined) return undefined;
    const ids = this.hooks.listPtsIds?.() ?? [];
    if (!ids.includes(ptsId)) return undefined;
    const ino = INO_PTS_BASE + BigInt(ptsId);
    return {
      inode: this.makeRecord(ino, "device", 0o620, 1n, `pts/${ptsId}`),
      entryVersion: `dev:pts:${ptsId}`,
    };
  }

  private listEntries(inode: InodeId): DirectoryEntry[] {
    if (inode === INO_ROOT) {
      return [
        { name: utf8Encoder.encode("null"), ino: INO_NULL, kind: "device" },
        { name: utf8Encoder.encode("ptmx"), ino: INO_PTMX, kind: "device" },
        { name: utf8Encoder.encode("pts"), ino: INO_PTS_DIR, kind: "directory" },
        { name: utf8Encoder.encode("urandom"), ino: INO_URANDOM, kind: "device" },
        { name: utf8Encoder.encode("zero"), ino: INO_ZERO, kind: "device" },
      ];
    }
    if (inode === INO_PTS_DIR) {
      const ids = this.hooks.listPtsIds?.() ?? [];
      return ids.map((id) => ({
        name: utf8Encoder.encode(String(id)),
        ino: INO_PTS_BASE + BigInt(id),
        kind: "device" as const,
      }));
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  private makeRecord(
    ino: InodeId,
    kind: InodeRecord["kind"],
    mode: number,
    nlink: bigint,
    deviceId?: string,
  ): InodeRecord {
    return {
      ino,
      dev: this.devId,
      kind,
      mode,
      uid: 0,
      gid: 0,
      nlink,
      size: 0n,
      blocks: 0n,
      atimeNs: this.bootTimeNs,
      mtimeNs: this.bootTimeNs,
      ctimeNs: this.bootTimeNs,
      fileIdentity: `${this.volumeId}:${ino.toString(16)}`,
      contentVersion: `dev:c:${ino.toString(16)}`,
      metadataVersion: `dev:m:${ino.toString(16)}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: kind === "directory",
      deviceId,
    };
  }
}

function fillRandomBounded(into: Uint8Array): void {
  let offset = 0;
  while (offset < into.byteLength) {
    const chunk = Math.min(MAX_CRYPTO_CHUNK, into.byteLength - offset);
    crypto.getRandomValues(into.subarray(offset, offset + chunk));
    offset += chunk;
  }
}

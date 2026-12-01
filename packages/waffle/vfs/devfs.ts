import {
  bytesEqual,
  clampDirPageLimit,
  compareBytes,
  findFirstIndexAfter,
  parseDecimalUint,
  sliceSortedDirectoryPage,
} from "./bytes.js";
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
  NodeKind,
  ParentLink,
  PreparedMutation,
  ReadlinkResult,
  SyncResult,
  VolumeId,
} from "./types.js";

const utf8Encoder = new TextEncoder();
const MAX_CRYPTO_CHUNK = 65_536;

export interface DevfsPtyHandle {
  readonly id: number;
  read(into: Uint8Array): Promise<number>;
  write(bytes: Uint8Array): Promise<number>;
  close(): Promise<void>;
}

export interface DevfsPtsDescriptor {
  readonly id: number;
  readonly uid: number;
  readonly gid: number;
  readonly mode?: number;
  readonly generation?: bigint;
}

export interface DevfsHooks {
  listPts?(): readonly DevfsPtsDescriptor[];
  statPts?(ptsId: number): DevfsPtsDescriptor | undefined;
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
const MAX_PTS_ID = 0x0fff_ffff;

interface StaticDevEntry {
  readonly nameBytes: Uint8Array;
  readonly ino: InodeId;
  readonly kind: NodeKind;
  readonly mode: number;
  readonly nlink: bigint;
  readonly deviceId: string | undefined;
  readonly versionTag: string;
}

/** Single byte-keyed static device table kept in canonical byte-lexicographic order. */
const STATIC_ROOT_ENTRIES: readonly StaticDevEntry[] = [
  {
    nameBytes: utf8Encoder.encode("null"),
    ino: INO_NULL,
    kind: "device",
    mode: 0o666,
    nlink: 1n,
    deviceId: "null",
    versionTag: "dev:null",
  },
  {
    nameBytes: utf8Encoder.encode("ptmx"),
    ino: INO_PTMX,
    kind: "device",
    mode: 0o666,
    nlink: 1n,
    deviceId: "ptmx",
    versionTag: "dev:ptmx",
  },
  {
    nameBytes: utf8Encoder.encode("pts"),
    ino: INO_PTS_DIR,
    kind: "directory",
    mode: 0o755,
    nlink: 2n,
    deviceId: undefined,
    versionTag: "dev:pts",
  },
  {
    nameBytes: utf8Encoder.encode("urandom"),
    ino: INO_URANDOM,
    kind: "device",
    mode: 0o666,
    nlink: 1n,
    deviceId: "urandom",
    versionTag: "dev:urandom",
  },
  {
    nameBytes: utf8Encoder.encode("zero"),
    ino: INO_ZERO,
    kind: "device",
    mode: 0o666,
    nlink: 1n,
    deviceId: "zero",
    versionTag: "dev:zero",
  },
];

const STATIC_ROOT_DIR_ENTRIES: readonly DirectoryEntry[] = STATIC_ROOT_ENTRIES.map((def) => ({
  name: def.nameBytes,
  ino: def.ino,
  kind: def.kind,
}));

const STATIC_BY_INO = new Map<InodeId, StaticDevEntry>(
  STATIC_ROOT_ENTRIES.map((def) => [def.ino, def]),
);

const PTS_NAME_BYTES = utf8Encoder.encode("pts");

let nextDevfsId = 1;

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
    const seq = nextDevfsId++;
    this.volumeId = options.volumeId ?? `devfs-${seq}`;
    this.devId = options.devId ?? 0x4000n + BigInt(seq);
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
    if (inode === INO_ROOT) return this.makeRecord(INO_ROOT, "directory", 0o755, 0, 0, 3n, 1n);
    const def = STATIC_BY_INO.get(inode);
    if (def) {
      return this.makeRecord(def.ino, def.kind, def.mode, 0, 0, def.nlink, 1n, def.deviceId);
    }
    if (inode >= INO_PTS_BASE) {
      const ptsId = Number(inode - INO_PTS_BASE);
      const pts = this.resolvePts(ptsId);
      if (!pts) throw new VfsErrnoError(Errno.ENOENT, "PTY slave does not exist");
      return this.makePtsRecord(pts);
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
    if (inode === INO_NULL || inode === INO_ZERO || inode === INO_URANDOM) {
      return bytes.byteLength;
    }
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
    if (inode === INO_ROOT) {
      return sliceSortedDirectoryPage(STATIC_ROOT_DIR_ENTRIES, cursor, limit);
    }
    if (inode === INO_PTS_DIR) {
      return this.pagePtsEntries(cursor, limit);
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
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
    if (inode === INO_PTS_DIR) return { parent: INO_ROOT, name: new Uint8Array(PTS_NAME_BYTES) };
    return undefined;
  }

  async getParentLinks(): Promise<{
    readonly links: readonly ParentLink[];
    readonly truncated: boolean;
  }> {
    return { links: [], truncated: false };
  }

  async release(): Promise<void> {}

  private lookupRoot(name: Uint8Array): LookupResult | undefined {
    for (const def of STATIC_ROOT_ENTRIES) {
      if (!bytesEqual(name, def.nameBytes)) continue;
      return {
        inode: this.makeRecord(def.ino, def.kind, def.mode, 0, 0, def.nlink, 1n, def.deviceId),
        entryVersion: def.versionTag,
      };
    }
    return undefined;
  }

  private lookupPts(name: Uint8Array): LookupResult | undefined {
    const ptsId = parseDecimalUint(name, 9);
    if (ptsId === undefined || ptsId > MAX_PTS_ID) return undefined;
    const pts = this.resolvePts(ptsId);
    if (!pts) return undefined;
    const gen = pts.generation ?? 1n;
    return {
      inode: this.makePtsRecord(pts),
      entryVersion: `dev:pts:${pts.id}:${gen.toString(16)}`,
    };
  }

  private resolvePts(ptsId: number): DevfsPtsDescriptor | undefined {
    if (!Number.isInteger(ptsId) || ptsId < 0 || ptsId > MAX_PTS_ID) return undefined;
    if (this.hooks.statPts) return this.hooks.statPts(ptsId);
    const list = this.hooks.listPts?.();
    if (!list) return undefined;
    return list.find((item) => item.id === ptsId);
  }

  private pagePtsEntries(cursor: DirectoryCursor, limit: number): DirectoryPage {
    const maxItems = clampDirPageLimit(limit);
    const list = this.hooks.listPts?.() ?? [];
    const sorted = Array.from(list, (item) => ({
      name: utf8Encoder.encode(String(item.id)),
      ino: INO_PTS_BASE + BigInt(item.id),
      kind: "device" as const,
    })).sort((a, b) => compareBytes(a.name, b.name));
    const start = findFirstIndexAfter(sorted, (entry) => entry.name, cursor.afterName);
    if (start >= sorted.length) return { entries: [], nextCursor: undefined, done: true };
    const entries = sorted.slice(start, start + maxItems);
    const done = start + entries.length >= sorted.length;
    return {
      entries,
      nextCursor: done
        ? undefined
        : { afterName: new Uint8Array(entries[entries.length - 1]!.name) },
      done,
    };
  }

  private makePtsRecord(pts: DevfsPtsDescriptor): InodeRecord {
    const ino = INO_PTS_BASE + BigInt(pts.id);
    const gen = pts.generation ?? 1n;
    return this.makeRecord(
      ino,
      "device",
      pts.mode ?? 0o620,
      pts.uid,
      pts.gid,
      1n,
      gen,
      `pts/${pts.id}`,
    );
  }

  private makeRecord(
    ino: InodeId,
    kind: NodeKind,
    mode: number,
    uid: number,
    gid: number,
    nlink: bigint,
    generation: bigint,
    deviceId?: string,
  ): InodeRecord {
    return {
      ino,
      dev: this.devId,
      kind,
      mode,
      uid,
      gid,
      nlink,
      size: 0n,
      blocks: 0n,
      atimeNs: this.bootTimeNs,
      mtimeNs: this.bootTimeNs,
      ctimeNs: this.bootTimeNs,
      fileIdentity: `${this.volumeId}:${ino.toString(16)}:${generation.toString(16)}`,
      contentVersion: `dev:c:${generation.toString(16)}`,
      metadataVersion: `dev:m:${generation.toString(16)}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: true,
      ...(deviceId !== undefined ? { deviceId } : {}),
    };
  }
}

function fillRandomBounded(target: Uint8Array): void {
  let offset = 0;
  while (offset < target.byteLength) {
    const chunk = Math.min(MAX_CRYPTO_CHUNK, target.byteLength - offset);
    crypto.getRandomValues(target.subarray(offset, offset + chunk));
    offset += chunk;
  }
}

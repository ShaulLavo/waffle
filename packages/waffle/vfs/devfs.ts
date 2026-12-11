import { ensureTtyTableBootTime, MAX_PTYS, TtyTableView } from "../proc/tty/table.js";
import { RetainedDirCursorTable, bytesEqual } from "./bytes.js";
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
import { SyntheticName } from "../core/synthetic-names.js";
import { DeviceNumber, ptsDeviceNumber, TtyDeviceKind } from "../core/filesystem.js";

const utf8Encoder = new TextEncoder();
const MAX_CRYPTO_CHUNK = 65_536;

const INO_ROOT = 1n;
const INO_NULL = 2n;
const INO_ZERO = 3n;
const INO_URANDOM = 4n;
const INO_PTMX = 5n;
const INO_PTS_DIR = 6n;
const INO_TTY = 7n;
const INO_FULL = 8n;
const INO_RANDOM = 9n;

/** The byte devices' names, which are also their device ids. */
const ByteDevice = {
  FULL: "full",
  RANDOM: "random",
  URANDOM: "urandom",
  ZERO: "zero",
} as const;

/**
 * A devfs node's type. A device always carries its id and its number, so its stat (which goes by
 * `rdev`) and its directory entry (which goes by `kind`) both call it a character device.
 */
type DevNode =
  | { readonly kind: typeof NodeKinds.DIRECTORY }
  | {
      readonly kind: typeof NodeKinds.DEVICE;
      readonly deviceId: string;
      /** The device's Linux number. */
      readonly rdev: bigint;
    };

const DIRECTORY_NODE: DevNode = { kind: NodeKinds.DIRECTORY };

type StaticDevEntry = DevNode & {
  readonly nameBytes: Uint8Array;
  readonly ino: InodeId;
  readonly mode: number;
  readonly nlink: bigint;
  readonly versionTag: string;
};

const STATIC_ROOT_ENTRIES: readonly StaticDevEntry[] = [
  {
    nameBytes: utf8Encoder.encode(ByteDevice.FULL),
    ino: INO_FULL,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.FULL,
    rdev: DeviceNumber.FULL,
    versionTag: "dev:full",
  },
  {
    nameBytes: utf8Encoder.encode(SyntheticName.NULL),
    ino: INO_NULL,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: SyntheticName.NULL,
    rdev: DeviceNumber.NULL,
    versionTag: "dev:null",
  },
  {
    nameBytes: utf8Encoder.encode("ptmx"),
    ino: INO_PTMX,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: TtyDeviceKind.PTMX,
    rdev: DeviceNumber.PTMX,
    versionTag: "dev:ptmx",
  },
  {
    nameBytes: utf8Encoder.encode("pts"),
    ino: INO_PTS_DIR,
    kind: NodeKinds.DIRECTORY,
    mode: 0o755,
    nlink: 2n,
    versionTag: "dev:pts",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.RANDOM),
    ino: INO_RANDOM,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.RANDOM,
    rdev: DeviceNumber.RANDOM,
    versionTag: "dev:random",
  },
  {
    nameBytes: utf8Encoder.encode("tty"),
    ino: INO_TTY,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: TtyDeviceKind.TTY,
    rdev: DeviceNumber.TTY,
    versionTag: "dev:tty",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.URANDOM),
    ino: INO_URANDOM,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.URANDOM,
    rdev: DeviceNumber.URANDOM,
    versionTag: "dev:urandom",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.ZERO),
    ino: INO_ZERO,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.ZERO,
    rdev: DeviceNumber.ZERO,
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

interface PtsBinding {
  readonly ptsId: number;
  readonly generation: bigint;
}

/** Bijective stateless packing of (generation, ptsId) into an InodeId (zero map growth). */
function encodePtsIno(ptsId: number, generation: bigint): InodeId {
  return (generation << 32n) | BigInt(ptsId);
}

function decodePtsIno(ino: InodeId): PtsBinding | undefined {
  const generation = ino >> 32n;
  if (generation <= 0n) return undefined;
  const ptsId = Number(ino & 0xffff_ffffn);
  if (ptsId < 0 || ptsId >= MAX_PTYS) return undefined;
  return { ptsId, generation };
}

function parsePtsSlotName(name: Uint8Array): number | undefined {
  if (name.byteLength === 0 || name.byteLength > 2) return undefined;
  if (name.byteLength === 2 && name[0] === 0x30) return undefined;
  let value = 0;
  for (let i = 0; i < name.byteLength; i++) {
    const ch = name[i]!;
    if (ch < 0x30 || ch > 0x39) return undefined;
    value = value * 10 + (ch - 0x30);
  }
  return value < MAX_PTYS ? value : undefined;
}

function validateTtyTableResolver(
  resolve: (context: CallerContext) => TtyTableView | undefined,
  bootTimeNs: bigint,
): (context: CallerContext) => TtyTableView | undefined {
  return (context) => {
    const view = resolve(context);
    if (!view) return undefined;
    if (view.bootTimeNs !== bootTimeNs) {
      throw new VfsErrnoError(Errno.EINVAL, "TTY table boot timestamp does not match devfs mount");
    }
    return view;
  };
}

let nextDevfsId = 1;

/** Virtual /dev filesystem: null, zero, full, random, urandom, static /dev/{ptmx,pts,tty}, and generation-bound /dev/pts/N lookup/stat. */
export class DevfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.DEVFS;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = INO_ROOT;
  readonly readOnlyDriver = true;

  readonly bootTimeNs: bigint;
  private readonly dirCursors = new RetainedDirCursorTable();
  private readonly resolveTtyTable: (context: CallerContext) => TtyTableView | undefined;

  constructor(
    options: {
      readonly volumeId?: VolumeId;
      readonly devId?: bigint;
      readonly bootTimeNs?: bigint;
      readonly ttyTable?:
        | SharedArrayBuffer
        | ((context: CallerContext) => TtyTableView | undefined);
    } = {},
  ) {
    const seq = nextDevfsId++;
    this.volumeId = options.volumeId ?? `devfs-${seq}`;
    this.devId = options.devId ?? 0x4000n + BigInt(seq);
    this.bootTimeNs = options.bootTimeNs ?? BigInt(Date.now()) * 1_000_000n;
    if (this.bootTimeNs <= 0n) throw new RangeError("devfs boot timestamp must be positive");
    if (typeof options.ttyTable === "function") {
      this.resolveTtyTable = validateTtyTableResolver(options.ttyTable, this.bootTimeNs);
    } else if (options.ttyTable) {
      const fixed = this.attachTtyTable(options.ttyTable);
      this.resolveTtyTable = () => fixed;
    } else {
      this.resolveTtyTable = () => undefined;
    }
  }

  /** Stamp an unstamped root `TtyTable` once for this devfs mount, or verify it already matches. */
  attachTtyTable(buffer: SharedArrayBuffer): TtyTableView {
    return ensureTtyTableBootTime(buffer, this.bootTimeNs);
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(name);
    if (directory === INO_PTS_DIR) return this.lookupPts(context, name);
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) return this.makeRecord(INO_ROOT, DIRECTORY_NODE, 0o755, 0, 0, 3n, 1n);
    const def = STATIC_BY_INO.get(inode);
    if (def) return this.staticRecord(def);
    const pts = decodePtsIno(inode);
    if (pts) return this.getattrPts(context, inode, pts);
    throw new VfsErrnoError(Errno.ENOENT, "Unknown device inode");
  }

  private lookupPts(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    const slot = parsePtsSlotName(name);
    if (slot === undefined) return undefined;
    const view = this.resolveTtyTable(context);
    if (!view) return undefined;
    const info = view.readSlot(slot);
    if (!info.openable || info.generation === 0) return undefined;
    const gen = BigInt(info.generation);
    const ino = encodePtsIno(slot, gen);
    return {
      inode: this.makeRecord(
        ino,
        {
          kind: NodeKinds.DEVICE,
          deviceId: `pts:${slot}:${info.generation}`,
          rdev: ptsDeviceNumber(slot),
        },
        info.mode,
        info.uid,
        info.gid,
        1n,
        gen,
      ),
      entryVersion: `dev:pts:${slot}:${info.generation}`,
    };
  }

  private getattrPts(context: CallerContext, inode: InodeId, pts: PtsBinding): InodeRecord {
    const view = this.resolveTtyTable(context);
    if (!view) throw new VfsErrnoError(Errno.ENOENT, "PTY slave does not exist");
    const info = view.readSlot(pts.ptsId);
    if (!info.openable || BigInt(info.generation) !== pts.generation) {
      throw new VfsErrnoError(Errno.ENOENT, "PTY slave generation is no longer openable");
    }
    return this.makeRecord(
      inode,
      {
        kind: NodeKinds.DEVICE,
        deviceId: `pts:${pts.ptsId}:${info.generation}`,
        rdev: ptsDeviceNumber(pts.ptsId),
      },
      info.mode,
      info.uid,
      info.gid,
      1n,
      pts.generation,
    );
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
    // As on Linux, /dev/full reads as /dev/zero, and /dev/random as /dev/urandom.
    if (inode === INO_ZERO || inode === INO_FULL) {
      into.fill(0);
      return into.byteLength;
    }
    if (inode === INO_URANDOM || inode === INO_RANDOM) {
      fillRandomBounded(into);
      return into.byteLength;
    }
    throw new VfsErrnoError(Errno.EINVAL, "Character device requires TTY transport");
  }

  async writeDevice(_context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number> {
    if (inode === INO_NULL || inode === INO_ZERO || inode === INO_URANDOM || inode === INO_RANDOM) {
      return bytes.byteLength;
    }
    // Every write to /dev/full fails, as Linux's write_full does.
    if (inode === INO_FULL) throw new VfsErrnoError(Errno.ENOSPC, "No space left on device");
    throw new VfsErrnoError(Errno.EINVAL, "Character device requires TTY transport");
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    if (inode === INO_ROOT) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: STATIC_ROOT_DIR_ENTRIES,
      }));
    }
    if (inode === INO_PTS_DIR) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: [],
      }));
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor);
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

  async release(): Promise<void> {
    this.dirCursors.clear();
  }

  private lookupRoot(name: Uint8Array): LookupResult | undefined {
    for (const def of STATIC_ROOT_ENTRIES) {
      if (!bytesEqual(name, def.nameBytes)) continue;
      return { inode: this.staticRecord(def), entryVersion: def.versionTag };
    }
    return undefined;
  }

  private staticRecord(def: StaticDevEntry): InodeRecord {
    return this.makeRecord(def.ino, def, def.mode, 0, 0, def.nlink, 1n);
  }

  private makeRecord(
    ino: InodeId,
    node: DevNode,
    mode: number,
    uid: number,
    gid: number,
    nlink: bigint,
    generation: bigint,
  ): InodeRecord {
    return {
      ino,
      dev: this.devId,
      kind: node.kind,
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
      ...(node.kind === NodeKinds.DEVICE ? { deviceId: node.deviceId, rdev: node.rdev } : {}),
    };
  }
}

function fillRandomBounded(target: Uint8Array): void {
  if (target.byteLength === 0) return;
  const scratch = new Uint8Array(Math.min(MAX_CRYPTO_CHUNK, target.byteLength));
  let offset = 0;
  while (offset < target.byteLength) {
    const chunk = Math.min(scratch.byteLength, target.byteLength - offset);
    const slice = chunk === scratch.byteLength ? scratch : scratch.subarray(0, chunk);
    crypto.getRandomValues(slice);
    target.set(slice, offset);
    offset += chunk;
  }
}

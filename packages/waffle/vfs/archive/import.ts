import { Sha256Hasher } from "../diskfs/crc32.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import type { ArchiveLimits, CommitReceipt } from "../public/types.js";
import {
  MutationKind,
  PATH_MAX,
  ROOT_CALLER,
  type FilesystemDriver,
  type InodeId,
} from "../types.js";
import {
  ARCHIVE_FRAME_HEADER_BYTES,
  ARCHIVE_MAGIC,
  ArchiveError,
  ArchiveFrameKind,
  bytesToHexLower,
  decodeDataFrame,
  decodeDirectoryFrame,
  decodeEndFrame,
  decodeFifoFrame,
  decodeFileEndFrame,
  decodeFileFrame,
  decodeFrameHeader,
  decodeHardlinkFrame,
  decodeHoleFrame,
  decodeManifestFrame,
  decodeSymlinkFrame,
  resolveArchiveLimits,
  validateEntryNameBytes,
  type ArchiveMetadata,
  type ManifestFrame,
} from "./format.js";
import {
  PagedArchiveInodeMap,
  PagedEntryKind,
  PagedMetadataRestoreLog,
  type PageSpillBacking,
} from "./paged-map.js";
import { NodeKinds } from "../../core/node-kinds.js";

const MAX_TREE_DEPTH = 512;

export interface ArchiveImportTarget {
  readonly driver: FilesystemDriver;
  readonly restoreMetadata?: (inode: InodeId, metadata: ArchiveMetadata) => Promise<void>;
  readonly commitDurable: () => Promise<CommitReceipt>;
  readonly abortCleanup: () => Promise<void>;
}

export interface ArchiveImportOptions {
  readonly signal?: AbortSignal;
  readonly limits?: Partial<ArchiveLimits>;
  readonly maxInodeMapPages?: number;
  readonly inodeMapBacking?: PageSpillBacking;
  readonly metadataLogBacking?: PageSpillBacking;
}

export interface ArchiveImportResult {
  readonly manifest: ManifestFrame;
  readonly entries: bigint;
  readonly inodes: bigint;
  readonly logicalBytes: bigint;
  readonly storedBytes: bigint;
  readonly sha256: string;
  readonly commit: CommitReceipt;
  readonly maxInodeMapResidentBytes: number;
}

interface ActiveFileStream {
  readonly archiveIno: bigint;
  readonly targetIno: InodeId;
  readonly expectedSize: bigint;
  currentOffset: bigint;
  writtenEnd: bigint;
}

interface ImportContext {
  readonly target: ArchiveImportTarget;
  readonly limits: ArchiveLimits;
  readonly signal: AbortSignal | undefined;
  readonly inodeMap: PagedArchiveInodeMap;
  readonly metaLog: PagedMetadataRestoreLog;
  nextArchiveId: bigint;
  entries: bigint;
  inodes: bigint;
  logicalBytes: bigint;
  storedBytes: bigint;
  activeFile: ActiveFileStream | undefined;
}

export async function importWorkspaceArchive(
  source: ReadableStream<Uint8Array>,
  target: ArchiveImportTarget,
  options: ArchiveImportOptions = {},
): Promise<ArchiveImportResult> {
  const limits = resolveArchiveLimits(options.limits);
  const reader = new BoundedStreamReader(source.getReader(), options.signal);
  const hasher = new Sha256Hasher();
  const inodeMap = new PagedArchiveInodeMap(
    options.maxInodeMapPages ?? 16,
    options.inodeMapBacking,
  );
  const metaLog = new PagedMetadataRestoreLog(
    Math.min(8, options.maxInodeMapPages ?? 8),
    options.metadataLogBacking,
  );

  const ctx: ImportContext = {
    target,
    limits,
    signal: options.signal,
    inodeMap,
    metaLog,
    nextArchiveId: 1n,
    entries: 0n,
    inodes: 0n,
    logicalBytes: 0n,
    storedBytes: 0n,
    activeFile: undefined,
  };

  let peakResidentBytes = 0;

  try {
    const magic = await reader.readExact(ARCHIVE_MAGIC.byteLength);
    for (let i = 0; i < ARCHIVE_MAGIC.byteLength; i++) {
      if (magic[i] !== ARCHIVE_MAGIC[i]) {
        throw new ArchiveError("INVALID_MAGIC", "Archive does not start with WAFDA001 magic");
      }
    }
    hasher.update(magic);

    // Frame 1: MANIFEST
    const manifestFrame = await readAndHashFrame(reader, hasher);
    if (manifestFrame.kind !== ArchiveFrameKind.MANIFEST) {
      throw new ArchiveError("INVALID_ORDER", "First archive frame must be MANIFEST");
    }
    const manifest = decodeManifestFrame(manifestFrame.payload);

    // Frame 2: Root DIRECTORY
    const rootFrame = await readAndHashFrame(reader, hasher);
    if (rootFrame.kind !== ArchiveFrameKind.DIRECTORY) {
      throw new ArchiveError("INVALID_ORDER", "Second archive frame must be root DIRECTORY");
    }
    await handleRootDirectory(ctx, rootFrame.payload);

    // Body frames until END
    while (true) {
      checkAborted(ctx.signal);
      const header = await reader.readExact(ARCHIVE_FRAME_HEADER_BYTES);
      const { kind, payloadLength } = decodeFrameHeader(header);
      const payload = payloadLength > 0 ? await reader.readExact(payloadLength) : new Uint8Array(0);

      if (kind === ArchiveFrameKind.END) {
        return await finalizeArchiveEnd(ctx, reader, hasher, manifest, payload, peakResidentBytes);
      }

      hasher.update(header);
      if (payload.byteLength > 0) hasher.update(payload);
      await dispatchBodyFrame(ctx, kind, payload);
      peakResidentBytes = Math.max(peakResidentBytes, inodeMap.residentBytes);
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      // Ignore reader cancel secondary failure
    }
    await target.abortCleanup();
    throw err;
  } finally {
    await inodeMap.clear();
    await metaLog.clear();
  }
}

async function finalizeArchiveEnd(
  ctx: ImportContext,
  reader: BoundedStreamReader,
  hasher: Sha256Hasher,
  manifest: ManifestFrame,
  payload: Uint8Array,
  peakResidentBytes: number,
): Promise<ArchiveImportResult> {
  const end = decodeEndFrame(payload);
  if (ctx.activeFile) {
    throw new ArchiveError("INVALID_ORDER", "END arrived while a file stream is open");
  }
  await reader.expectEof();
  const computed = bytesToHexLower(hasher.digest());
  if (computed !== end.sha256) {
    throw new ArchiveError("DIGEST_MISMATCH", "Archive SHA-256 digest mismatch");
  }
  if (
    end.entries !== ctx.entries ||
    end.inodes !== ctx.inodes ||
    end.logicalBytes !== ctx.logicalBytes ||
    end.storedBytes !== ctx.storedBytes
  ) {
    throw new ArchiveError("INVALID_CONTROL", "Archive END summary counts do not match stream");
  }
  await applyRestoredMetadataReverse(ctx);
  const commit = await ctx.target.commitDurable();
  return {
    manifest,
    entries: ctx.entries,
    inodes: ctx.inodes,
    logicalBytes: ctx.logicalBytes,
    storedBytes: ctx.storedBytes,
    sha256: computed,
    commit,
    maxInodeMapResidentBytes: Math.max(peakResidentBytes, ctx.inodeMap.residentBytes),
  };
}

async function readAndHashFrame(
  reader: BoundedStreamReader,
  hasher: Sha256Hasher,
): Promise<{ readonly kind: number; readonly payload: Uint8Array }> {
  const header = await reader.readExact(ARCHIVE_FRAME_HEADER_BYTES);
  const { kind, payloadLength } = decodeFrameHeader(header);
  const payload = payloadLength > 0 ? await reader.readExact(payloadLength) : new Uint8Array(0);
  hasher.update(header);
  if (payload.byteLength > 0) hasher.update(payload);
  return { kind, payload };
}

async function handleRootDirectory(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const dir = decodeDirectoryFrame(payload);
  if (dir.inodeId !== 1n || dir.parentId !== 0n || dir.name.byteLength !== 0) {
    throw new ArchiveError(
      "INVALID_ORDER",
      "Root DIRECTORY must have inodeId=1, parentId=0, and empty name",
    );
  }
  if (dir.metadata.treeSeal && !dir.metadata.inodeSeal) {
    throw new ArchiveError("INVALID_SEAL", "Directory with treeSeal must also have inodeSeal");
  }
  ctx.nextArchiveId = 2n;
  ctx.inodes = 1n;
  countImportEntry(ctx);
  const rootIno = ctx.target.driver.rootInode;
  await ctx.inodeMap.set(1n, {
    targetIno: rootIno,
    kind: PagedEntryKind.DIRECTORY,
    inodeSeal: dir.metadata.inodeSeal,
    treeSeal: dir.metadata.treeSeal,
    depth: 0,
    pathLen: 1,
  });
  await ctx.metaLog.push({ targetIno: rootIno, metadata: dir.metadata });
}

async function dispatchBodyFrame(
  ctx: ImportContext,
  kind: number,
  payload: Uint8Array,
): Promise<void> {
  if (ctx.activeFile) {
    if (kind === ArchiveFrameKind.DATA) return handleDataFrame(ctx, payload);
    if (kind === ArchiveFrameKind.HOLE) return handleHoleFrame(ctx, payload);
    if (kind === ArchiveFrameKind.FILE_END) return handleFileEndFrame(ctx, payload);
    throw new ArchiveError(
      "INVALID_ORDER",
      "Only DATA, HOLE, or FILE_END allowed during file stream",
    );
  }
  switch (kind) {
    case ArchiveFrameKind.DIRECTORY:
      return handleDirectoryFrame(ctx, payload);
    case ArchiveFrameKind.FILE:
      return handleFileFrame(ctx, payload);
    case ArchiveFrameKind.SYMLINK:
      return handleSymlinkFrame(ctx, payload);
    case ArchiveFrameKind.FIFO:
      return handleFifoFrame(ctx, payload);
    case ArchiveFrameKind.HARDLINK:
      return handleHardlinkFrame(ctx, payload);
    default:
      throw new ArchiveError("INVALID_ORDER", `Unexpected frame kind ${kind} outside file stream`);
  }
}

async function resolveParent(
  ctx: ImportContext,
  parentId: bigint,
  name: Uint8Array,
): Promise<{
  readonly targetIno: InodeId;
  readonly treeSeal: boolean;
  readonly childDepth: number;
  readonly childPathLen: number;
}> {
  const parent = await ctx.inodeMap.get(parentId);
  if (!parent || parent.kind !== PagedEntryKind.DIRECTORY) {
    throw new ArchiveError("INVALID_ORDER", `Parent directory ${parentId} does not exist`);
  }
  const childDepth = parent.depth + 1;
  const childPathLen = parent.pathLen + (parent.pathLen === 1 ? 0 : 1) + name.byteLength;
  if (childDepth > MAX_TREE_DEPTH || childPathLen > PATH_MAX) {
    throw new ArchiveError("INVALID_PATH", "Restored entry exceeds VFS depth or PATH_MAX");
  }
  return { targetIno: parent.targetIno, treeSeal: parent.treeSeal, childDepth, childPathLen };
}

function assertExpectedNewInodeId(ctx: ImportContext, inodeId: bigint): void {
  if (inodeId !== ctx.nextArchiveId) {
    throw new ArchiveError(
      "INVALID_ORDER",
      `Expected archive inodeId ${ctx.nextArchiveId}, got ${inodeId}`,
    );
  }
  ctx.nextArchiveId++;
  ctx.inodes++;
}

function assertCompatibleSeal(
  parentTreeSealed: boolean,
  isDir: boolean,
  meta: ArchiveMetadata,
): void {
  if (isDir && meta.treeSeal && !meta.inodeSeal) {
    throw new ArchiveError("INVALID_SEAL", "Directory with treeSeal must also have inodeSeal");
  }
  if (!parentTreeSealed) return;
  if (isDir && (!meta.treeSeal || !meta.inodeSeal)) {
    throw new ArchiveError("INVALID_SEAL", "Child directory inside sealed tree must be sealed");
  }
  if (!isDir && !meta.inodeSeal) {
    throw new ArchiveError("INVALID_SEAL", "Child inode inside sealed tree must have inodeSeal");
  }
}

async function handleDirectoryFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const dir = decodeDirectoryFrame(payload);
  validateEntryNameBytes(dir.name);
  assertExpectedNewInodeId(ctx, dir.inodeId);
  countImportEntry(ctx);
  const parent = await resolveParent(ctx, dir.parentId, dir.name);
  assertCompatibleSeal(parent.treeSeal, true, dir.metadata);
  const applied = await applyCreateUnique(ctx.target.driver, {
    kind: MutationKind.CREATE,
    parent: parent.targetIno,
    name: dir.name,
    nodeKind: NodeKinds.DIRECTORY,
    mode: 0o700, // writable during restore; real mode/seals applied at finalization!
    uid: dir.metadata.uid,
    gid: dir.metadata.gid,
    exclusive: true,
  });
  const targetIno = applied.inode!.ino;
  await ctx.inodeMap.set(dir.inodeId, {
    targetIno,
    kind: PagedEntryKind.DIRECTORY,
    inodeSeal: dir.metadata.inodeSeal,
    treeSeal: dir.metadata.treeSeal,
    depth: parent.childDepth,
    pathLen: parent.childPathLen,
  });
  await ctx.metaLog.push({ targetIno, metadata: dir.metadata });
}

async function handleFileFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const file = decodeFileFrame(payload);
  assertExpectedNewInodeId(ctx, file.inodeId);
  countImportEntry(ctx);
  if (ctx.logicalBytes + file.size > ctx.limits.maxLogicalBytes) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxLogicalBytes exceeded");
  }
  ctx.logicalBytes += file.size;
  const parent = await resolveParent(ctx, file.parentId, file.name);
  assertCompatibleSeal(parent.treeSeal, false, file.metadata);
  const applied = await applyCreateUnique(ctx.target.driver, {
    kind: MutationKind.CREATE,
    parent: parent.targetIno,
    name: file.name,
    nodeKind: NodeKinds.FILE,
    mode: 0o600,
    uid: file.metadata.uid,
    gid: file.metadata.gid,
    exclusive: true,
  });
  const targetIno = applied.inode!.ino;
  await ctx.inodeMap.set(file.inodeId, {
    targetIno,
    kind: PagedEntryKind.FILE,
    inodeSeal: file.metadata.inodeSeal,
    treeSeal: false,
    depth: parent.childDepth,
    pathLen: parent.childPathLen,
  });
  await ctx.metaLog.push({ targetIno, metadata: file.metadata });
  ctx.activeFile = {
    archiveIno: file.inodeId,
    targetIno,
    expectedSize: file.size,
    currentOffset: 0n,
    writtenEnd: 0n,
  };
}

async function handleDataFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const active = ctx.activeFile!;
  const frame = decodeDataFrame(payload);
  if (frame.inodeId !== active.archiveIno || frame.offset !== active.currentOffset) {
    throw new ArchiveError("INVALID_ORDER", "DATA frame inodeId or offset mismatch");
  }
  const nextOff = frame.offset + BigInt(frame.data.byteLength);
  if (nextOff > active.expectedSize) {
    throw new ArchiveError("INVALID_ORDER", "DATA frame exceeds declared file size");
  }
  if (ctx.storedBytes + BigInt(frame.data.byteLength) > ctx.limits.maxStoredBytes) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxStoredBytes exceeded");
  }
  ctx.storedBytes += BigInt(frame.data.byteLength);
  await ctx.target.driver.apply(ROOT_CALLER, {
    kind: MutationKind.WRITE,
    inode: active.targetIno,
    offset: frame.offset,
    bytes: frame.data,
    append: false,
  });
  active.currentOffset = nextOff;
  active.writtenEnd = nextOff;
}

async function handleHoleFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const active = ctx.activeFile!;
  const frame = decodeHoleFrame(payload);
  if (frame.inodeId !== active.archiveIno || frame.offset !== active.currentOffset) {
    throw new ArchiveError("INVALID_ORDER", "HOLE frame inodeId or offset mismatch");
  }
  const nextOff = frame.offset + frame.length;
  if (nextOff > active.expectedSize) {
    throw new ArchiveError("INVALID_ORDER", "HOLE frame exceeds declared file size");
  }
  active.currentOffset = nextOff;
}

async function handleFileEndFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const active = ctx.activeFile!;
  const frame = decodeFileEndFrame(payload);
  if (
    frame.inodeId !== active.archiveIno ||
    frame.finalOffset !== active.expectedSize ||
    active.currentOffset !== active.expectedSize
  ) {
    throw new ArchiveError("INVALID_ORDER", "FILE_END offset does not match declared file size");
  }
  if (active.writtenEnd < active.expectedSize) {
    await ctx.target.driver.apply(ROOT_CALLER, {
      kind: MutationKind.TRUNCATE,
      inode: active.targetIno,
      size: active.expectedSize,
    });
  }
  ctx.activeFile = undefined;
}

async function handleSymlinkFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const link = decodeSymlinkFrame(payload);
  assertExpectedNewInodeId(ctx, link.inodeId);
  countImportEntry(ctx);
  const parent = await resolveParent(ctx, link.parentId, link.name);
  assertCompatibleSeal(parent.treeSeal, false, link.metadata);
  const applied = await applyCreateUnique(ctx.target.driver, {
    kind: MutationKind.SYMLINK,
    parent: parent.targetIno,
    name: link.name,
    target: link.target,
    uid: link.metadata.uid,
    gid: link.metadata.gid,
  });
  const targetIno = applied.inode!.ino;
  await ctx.inodeMap.set(link.inodeId, {
    targetIno,
    kind: PagedEntryKind.SYMLINK,
    inodeSeal: link.metadata.inodeSeal,
    treeSeal: false,
    depth: parent.childDepth,
    pathLen: parent.childPathLen,
  });
  await ctx.metaLog.push({ targetIno, metadata: link.metadata });
}

async function handleFifoFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const fifo = decodeFifoFrame(payload);
  assertExpectedNewInodeId(ctx, fifo.inodeId);
  countImportEntry(ctx);
  const parent = await resolveParent(ctx, fifo.parentId, fifo.name);
  assertCompatibleSeal(parent.treeSeal, false, fifo.metadata);
  const applied = await applyCreateUnique(ctx.target.driver, {
    kind: MutationKind.CREATE,
    parent: parent.targetIno,
    name: fifo.name,
    nodeKind: NodeKinds.FIFO,
    mode: 0o600,
    uid: fifo.metadata.uid,
    gid: fifo.metadata.gid,
    exclusive: true,
  });
  const targetIno = applied.inode!.ino;
  await ctx.inodeMap.set(fifo.inodeId, {
    targetIno,
    kind: PagedEntryKind.FIFO,
    inodeSeal: fifo.metadata.inodeSeal,
    treeSeal: false,
    depth: parent.childDepth,
    pathLen: parent.childPathLen,
  });
  await ctx.metaLog.push({ targetIno, metadata: fifo.metadata });
}

async function handleHardlinkFrame(ctx: ImportContext, payload: Uint8Array): Promise<void> {
  const link = decodeHardlinkFrame(payload);
  countImportEntry(ctx);
  const parent = await resolveParent(ctx, link.parentId, link.name);
  const target = await ctx.inodeMap.get(link.targetInodeId);
  if (!target) {
    throw new ArchiveError(
      "INVALID_HARDLINK",
      `Hardlink target inode ${link.targetInodeId} is unknown or forward-referenced`,
    );
  }
  if (target.kind === PagedEntryKind.DIRECTORY) {
    throw new ArchiveError("INVALID_HARDLINK", "Directory hardlinks are forbidden");
  }
  if (parent.treeSeal && !target.inodeSeal) {
    throw new ArchiveError(
      "INVALID_SEAL",
      "Hardlink inside sealed tree must target a sealed inode",
    );
  }
  await applyCreateUnique(ctx.target.driver, {
    kind: MutationKind.LINK,
    parent: parent.targetIno,
    name: link.name,
    targetIno: target.targetIno,
  });
}

async function applyCreateUnique(
  driver: FilesystemDriver,
  tx: Parameters<FilesystemDriver["apply"]>[1],
) {
  try {
    return await driver.apply(ROOT_CALLER, tx);
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) {
      throw new ArchiveError("INVALID_PATH", "Duplicate entry name in parent directory");
    }
    throw err;
  }
}

interface RestorableMetadataDriver {
  restoreArchiveMetadata(inode: InodeId, metadata: ArchiveMetadata): Promise<void> | void;
}

function hasArchiveMetadataRestorer(
  driver: FilesystemDriver,
): driver is FilesystemDriver & RestorableMetadataDriver {
  return (
    "restoreArchiveMetadata" in driver &&
    typeof (driver as unknown as RestorableMetadataDriver).restoreArchiveMetadata === "function"
  );
}

async function applyRestoredMetadataReverse(ctx: ImportContext): Promise<void> {
  const driverRestorer = hasArchiveMetadataRestorer(ctx.target.driver)
    ? ctx.target.driver
    : undefined;
  for (let i = ctx.metaLog.size - 1; i >= 0; i--) {
    checkAborted(ctx.signal);
    const item = await ctx.metaLog.get(i);
    if (ctx.target.restoreMetadata) {
      await ctx.target.restoreMetadata(item.targetIno, item.metadata);
      continue;
    }
    if (driverRestorer) {
      await driverRestorer.restoreArchiveMetadata(item.targetIno, item.metadata);
      continue;
    }
    await ctx.target.driver.apply(ROOT_CALLER, {
      kind: MutationKind.CHMOD,
      inode: item.targetIno,
      mode: item.metadata.mode,
    });
    await ctx.target.driver.apply(ROOT_CALLER, {
      kind: MutationKind.SET_TIMES,
      inode: item.targetIno,
      atimeNs: item.metadata.atimeNs,
      mtimeNs: item.metadata.mtimeNs,
    });
  }
}

function countImportEntry(ctx: ImportContext): void {
  ctx.entries++;
  if (ctx.entries > BigInt(ctx.limits.maxEntries)) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxEntries exceeded");
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ArchiveError("ABORTED", "Archive import aborted");
  }
}

/**
 * Bounded stream byte reader that never buffers the archive beyond the current chunk
 * plus one bounded frame slice.
 */
class BoundedStreamReader {
  private pending: Uint8Array | undefined;
  private offset = 0;
  private eof = false;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly signal: AbortSignal | undefined,
  ) {}

  async readExact(byteLength: number): Promise<Uint8Array> {
    const out = new Uint8Array(byteLength);
    let filled = 0;
    while (filled < byteLength) {
      checkAborted(this.signal);
      if (!this.pending || this.offset >= this.pending.byteLength) {
        const next = await this.readWithAbort();
        if (next.done || !next.value) {
          this.eof = true;
          throw new ArchiveError("TRUNCATED", "Unexpected EOF while reading archive frame");
        }
        this.pending = next.value;
        this.offset = 0;
        if (this.pending.byteLength === 0) continue;
      }
      const pending = this.pending;
      if (!pending) continue;
      const avail = pending.byteLength - this.offset;
      const take = Math.min(avail, byteLength - filled);
      out.set(pending.subarray(this.offset, this.offset + take), filled);
      this.offset += take;
      filled += take;
    }
    return out;
  }

  async expectEof(): Promise<void> {
    if (this.pending && this.offset < this.pending.byteLength) {
      throw new ArchiveError("TRAILING_DATA", "Unexpected trailing bytes after END frame");
    }
    if (this.eof) return;
    while (true) {
      checkAborted(this.signal);
      const next = await this.readWithAbort();
      if (next.done) {
        this.eof = true;
        return;
      }
      if (next.value && next.value.byteLength > 0) {
        throw new ArchiveError("TRAILING_DATA", "Unexpected trailing bytes after END frame");
      }
    }
  }

  async cancel(): Promise<void> {
    await this.reader.cancel();
  }

  private async readWithAbort(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }> {
    const signal = this.signal;
    if (!signal) return this.reader.read();
    checkAborted(signal);
    return new Promise<{ readonly done: boolean; readonly value?: Uint8Array }>(
      (resolve, reject) => {
        const onAbort = (): void => {
          void this.reader.cancel().catch(() => undefined);
          reject(new ArchiveError("ABORTED", "Archive import aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.reader.read().then(
          (res) => {
            signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      },
    );
  }
}

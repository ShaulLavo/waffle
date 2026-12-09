import { Sha256Hasher } from "../diskfs/crc32.js";
import type { ArchiveLimits } from "../public/types.js";
import {
  BLOCK_SIZE,
  ROOT_CALLER,
  type DirectoryCursor,
  type DirectoryEntry,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
} from "../types.js";
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_MAGIC,
  ARCHIVE_MAX_DATA_CHUNK_BYTES,
  ArchiveError,
  bytesToHexLower,
  encodeDataFrame,
  encodeDirectoryFrame,
  encodeEndFrame,
  encodeFifoFrame,
  encodeFileEndFrame,
  encodeFileFrame,
  encodeHardlinkFrame,
  encodeHoleFrame,
  encodeManifestFrame,
  encodeSymlinkFrame,
  resolveArchiveLimits,
  type ArchiveMetadata,
} from "./format.js";
import { NodeKinds } from "../../core/node-kinds.js";

export interface ArchiveExportSource {
  readonly driver: FilesystemDriver;
  readonly sourceUuid: string;
  readonly commit: bigint;
}

export interface ArchiveExportOptions {
  readonly signal?: AbortSignal;
  readonly limits?: Partial<ArchiveLimits>;
}

interface DirFrameState {
  readonly sourceIno: InodeId;
  readonly archiveId: bigint;
  cursor: DirectoryCursor | undefined;
  batch: readonly DirectoryEntry[];
  batchIndex: number;
  done: boolean;
}

interface ExportState {
  readonly driver: FilesystemDriver;
  readonly limits: ArchiveLimits;
  readonly signal: AbortSignal | undefined;
  readonly hasher: Sha256Hasher;
  /** Tracks ONLY multi-link non-directory inodes (`nlink > 1`) for hardlink backreferences. */
  readonly seenMultiLink: Map<InodeId, bigint>;
  nextArchiveId: bigint;
  entries: bigint;
  inodes: bigint;
  logicalBytes: bigint;
  storedBytes: bigint;
}

const PAGES_PER_READ_BATCH = Math.floor(ARCHIVE_MAX_DATA_CHUNK_BYTES / BLOCK_SIZE); // 15 * 4096 = 61,440 <= 65,520

/**
 * Strictly pull-driven streaming exporter (`WAFDA001`):
 * advances at most ONE bounded frame (<= 65,536 B) per consumer `pull()` call,
 * enforcing backpressure and releasing pinned file revisions on cancel/error.
 */
export function exportWorkspaceArchive(
  source: ArchiveExportSource,
  options: ArchiveExportOptions = {},
): ReadableStream<Uint8Array> {
  // Validate limits synchronously so invalid options fail before acquiring resources.
  const limits = resolveArchiveLimits(options.limits);
  const signal = options.signal;
  const gen = generateArchiveFrames(source, limits, signal);

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await gen.next();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel() {
        try {
          await gen.return(undefined);
        } catch {
          // Ignore cleanup secondary error on cancel
        }
      },
    },
    { highWaterMark: 1 },
  );
}

async function* generateArchiveFrames(
  source: ArchiveExportSource,
  limits: ArchiveLimits,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array, void, void> {
  checkAborted(signal);
  const state: ExportState = {
    driver: source.driver,
    limits,
    signal,
    hasher: new Sha256Hasher(),
    seenMultiLink: new Map<InodeId, bigint>(),
    nextArchiveId: 1n,
    entries: 0n,
    inodes: 0n,
    logicalBytes: 0n,
    storedBytes: 0n,
  };

  yield hashFrame(state, ARCHIVE_MAGIC);
  yield hashFrame(
    state,
    encodeManifestFrame({
      format: ARCHIVE_FORMAT_V1,
      sourceUuid: source.sourceUuid,
      features: 0,
      commit: source.commit,
    }),
  );

  const rootRec = await source.driver.getattr(ROOT_CALLER, source.driver.rootInode);
  if (rootRec.kind !== NodeKinds.DIRECTORY) {
    throw new ArchiveError("INVALID_ORDER", "Source root inode is not a directory");
  }
  const rootArchiveId = allocateInodeId(state);
  countEntry(state);
  yield hashFrame(
    state,
    encodeDirectoryFrame({
      inodeId: rootArchiveId,
      parentId: 0n,
      name: new Uint8Array(0),
      metadata: recordToArchiveMetadata(rootRec),
    }),
  );

  const stack: DirFrameState[] = [
    {
      sourceIno: rootRec.ino,
      archiveId: rootArchiveId,
      cursor: undefined,
      batch: [],
      batchIndex: 0,
      done: false,
    },
  ];

  yield* walkAndEmitTree(state, stack);

  const sha256 = bytesToHexLower(state.hasher.digest());
  yield encodeEndFrame({
    entries: state.entries,
    inodes: state.inodes,
    logicalBytes: state.logicalBytes,
    storedBytes: state.storedBytes,
    sha256,
  });
}

async function* walkAndEmitTree(
  state: ExportState,
  stack: DirFrameState[],
): AsyncGenerator<Uint8Array, void, void> {
  while (stack.length > 0) {
    checkAborted(state.signal);
    const top = stack[stack.length - 1]!;
    if (top.batchIndex >= top.batch.length) {
      if (top.done) {
        stack.pop();
        continue;
      }
      const page = await state.driver.readDirectory(
        ROOT_CALLER,
        top.sourceIno,
        top.cursor ?? {},
        128,
      );
      top.batch = page.entries;
      top.batchIndex = 0;
      top.cursor = page.nextCursor;
      top.done = page.done;
      if (top.batch.length === 0) continue;
    }
    const entry = top.batch[top.batchIndex++]!;
    yield* emitDirectoryChild(state, top.archiveId, entry, stack);
  }
}

async function* emitDirectoryChild(
  state: ExportState,
  parentArchiveId: bigint,
  entry: DirectoryEntry,
  stack: DirFrameState[],
): AsyncGenerator<Uint8Array, void, void> {
  const rec = await state.driver.getattr(ROOT_CALLER, entry.ino);
  if (rec.kind === NodeKinds.DIRECTORY) {
    const dirId = allocateInodeId(state);
    countEntry(state);
    yield hashFrame(
      state,
      encodeDirectoryFrame({
        inodeId: dirId,
        parentId: parentArchiveId,
        name: entry.name,
        metadata: recordToArchiveMetadata(rec),
      }),
    );
    stack.push({
      sourceIno: rec.ino,
      archiveId: dirId,
      cursor: undefined,
      batch: [],
      batchIndex: 0,
      done: false,
    });
    return;
  }

  if (
    rec.kind !== NodeKinds.FILE &&
    rec.kind !== NodeKinds.SYMLINK &&
    rec.kind !== NodeKinds.FIFO
  ) {
    throw new ArchiveError(
      "UNSUPPORTED_ENTRY",
      `Unsupported persistent entry type '${rec.kind}' in workspace export`,
    );
  }

  const priorId = rec.nlink > 1n ? state.seenMultiLink.get(rec.ino) : undefined;
  if (priorId !== undefined) {
    countEntry(state);
    yield hashFrame(
      state,
      encodeHardlinkFrame({
        parentId: parentArchiveId,
        name: entry.name,
        targetInodeId: priorId,
      }),
    );
    return;
  }

  const archiveId = allocateInodeId(state);
  if (rec.nlink > 1n) state.seenMultiLink.set(rec.ino, archiveId);
  countEntry(state);

  if (rec.kind === NodeKinds.SYMLINK) {
    const link = await state.driver.readlink(ROOT_CALLER, rec.ino);
    yield hashFrame(
      state,
      encodeSymlinkFrame({
        inodeId: archiveId,
        parentId: parentArchiveId,
        name: entry.name,
        metadata: recordToArchiveMetadata(rec),
        target: link.target,
      }),
    );
    return;
  }

  if (rec.kind === NodeKinds.FIFO) {
    yield hashFrame(
      state,
      encodeFifoFrame({
        inodeId: archiveId,
        parentId: parentArchiveId,
        name: entry.name,
        metadata: recordToArchiveMetadata(rec),
      }),
    );
    return;
  }

  yield* emitRegularFile(state, archiveId, parentArchiveId, entry.name, rec);
}

async function* emitRegularFile(
  state: ExportState,
  archiveId: bigint,
  parentArchiveId: bigint,
  name: Uint8Array,
  rec: InodeRecord,
): AsyncGenerator<Uint8Array, void, void> {
  const revision = await state.driver.captureRevision(ROOT_CALLER, rec.ino);
  try {
    const size = revision.size;
    if (state.logicalBytes + size > state.limits.maxLogicalBytes) {
      throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxLogicalBytes exceeded during export");
    }
    state.logicalBytes += size;
    yield hashFrame(
      state,
      encodeFileFrame({
        inodeId: archiveId,
        parentId: parentArchiveId,
        name,
        metadata: recordToArchiveMetadata(rec),
        size,
      }),
    );
    yield* streamFilePayload(state, archiveId, revision, size);
    yield hashFrame(state, encodeFileEndFrame({ inodeId: archiveId, finalOffset: size }));
  } finally {
    state.driver.releaseRevision(revision);
  }
}

async function* streamFilePayload(
  state: ExportState,
  archiveId: bigint,
  revision: Awaited<ReturnType<FilesystemDriver["captureRevision"]>>,
  size: bigint,
): AsyncGenerator<Uint8Array, void, void> {
  const totalPages = Number((size + BigInt(BLOCK_SIZE - 1)) / BigInt(BLOCK_SIZE));
  let offset = 0n;
  let pendingHoleStart: bigint | undefined;
  let pendingHoleLen = 0n;
  let pageCursor = 0;

  while (pageCursor < totalPages) {
    checkAborted(state.signal);
    const batchCount = Math.min(PAGES_PER_READ_BATCH, totalPages - pageCursor);
    const pages = await state.driver.readPages(revision, BigInt(pageCursor), batchCount);
    const framesToYield: Uint8Array[] = [];
    let dataStartOffset = -1n;
    const dataChunks: Uint8Array[] = [];
    let dataBytes = 0;

    const queueHole = (): void => {
      if (pendingHoleStart === undefined || pendingHoleLen === 0n) return;
      framesToYield.push(encodeHoleFrame(archiveId, pendingHoleStart, pendingHoleLen));
      pendingHoleStart = undefined;
      pendingHoleLen = 0n;
    };

    const queueData = (): void => {
      if (dataBytes === 0 || dataStartOffset < 0n) return;
      const merged = mergeChunks(dataChunks, dataBytes);
      if (state.storedBytes + BigInt(merged.byteLength) > state.limits.maxStoredBytes) {
        throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxStoredBytes exceeded during export");
      }
      state.storedBytes += BigInt(merged.byteLength);
      framesToYield.push(encodeDataFrame(archiveId, dataStartOffset, merged));
      dataStartOffset = -1n;
      dataChunks.length = 0;
      dataBytes = 0;
    };

    for (let i = 0; i < pages.length; i++) {
      const remaining = size - offset;
      const sliceLen = remaining < BigInt(BLOCK_SIZE) ? Number(remaining) : BLOCK_SIZE;
      const slice = pages[i]!.subarray(0, sliceLen);
      if (isAllZero(slice)) {
        queueData();
        pendingHoleStart = pendingHoleStart ?? offset;
        pendingHoleLen += BigInt(sliceLen);
      } else {
        queueHole();
        dataStartOffset = dataStartOffset < 0n ? offset : dataStartOffset;
        dataChunks.push(slice);
        dataBytes += sliceLen;
      }
      offset += BigInt(sliceLen);
    }
    queueData();
    for (const f of framesToYield) yield hashFrame(state, f);
    pageCursor += batchCount;
  }
  if (pendingHoleStart !== undefined && pendingHoleLen > 0n) {
    yield hashFrame(state, encodeHoleFrame(archiveId, pendingHoleStart, pendingHoleLen));
  }
}

function hashFrame(state: ExportState, chunk: Uint8Array): Uint8Array {
  checkAborted(state.signal);
  state.hasher.update(chunk);
  return chunk;
}

function mergeChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function isAllZero(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.byteLength; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function allocateInodeId(state: ExportState): bigint {
  const id = state.nextArchiveId++;
  state.inodes++;
  return id;
}

function countEntry(state: ExportState): void {
  state.entries++;
  if (state.entries > BigInt(state.limits.maxEntries)) {
    throw new ArchiveError("LIMIT_EXCEEDED", "Archive maxEntries exceeded during export");
  }
}

function recordToArchiveMetadata(rec: InodeRecord): ArchiveMetadata {
  return {
    mode: rec.mode & 0o7777,
    uid: rec.uid >>> 0,
    gid: rec.gid >>> 0,
    atimeNs: rec.atimeNs,
    mtimeNs: rec.mtimeNs,
    ctimeNs: rec.ctimeNs,
    inodeSeal: rec.inodeSealed,
    treeSeal: rec.treeSealed,
  };
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ArchiveError("ABORTED", "Archive export aborted");
  }
}

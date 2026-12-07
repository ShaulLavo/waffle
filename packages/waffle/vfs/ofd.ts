import type { DevfsPtyHandle } from "./devfs.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import type { VfsLockManager } from "./locks.js";
import { assertUnsealedForContent, assertWritableMount } from "./permissions.js";
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type AppliedMutation,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type InodeStat,
  type LockConflict,
  type LockRequest,
  type MountFlags,
  type MountId,
  type OpenOptions,
  type PathStat,
  type PreparedMutation,
  type SyncResult,
} from "./types.js";
import type { MutationWatchEvent } from "./watch.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);
const MAX_REVISION_BATCH_PAGES = 64;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_LOCK_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

let nextFdId = 1n;

/** Allocate a globally unique descriptor slot ID shared by direct OFDs and canonical FD tables. */
export function allocateFdSlotId(): bigint {
  return nextFdId++;
}

interface LockHolderOverride {
  readonly pid: number;
  readonly fdId: bigint;
}

export interface VfsOpenFile {
  readonly ofdId: bigint;
  readonly mountId: MountId;
  readonly fsId: string;
  readonly inode: InodeId;
  readonly access: OpenOptions["access"];
  readonly append: boolean;
  readonly syncOnWrite: boolean;
  readonly ptyHandle?: DevfsPtyHandle;
  setAppend(value: boolean): void;
  stat(): Promise<InodeStat>;
  read(
    into: Uint8Array,
    options?: {
      readonly offset?: bigint;
      readonly nonBlock?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<number>;
  /**
   * Multi-frame read holding one OFD cursor lock (for non-pread) and one captured revision
   * across all frames so concurrent reads/writes never interleave offsets or split revisions.
   */
  readFramed(
    maxBytes: number,
    chunkSize: number,
    onChunk: (chunk: Uint8Array, isFinal: boolean) => Promise<boolean>,
    options?: {
      readonly offset?: bigint;
      readonly nonBlock?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<number>;
  write(
    bytes: Uint8Array,
    options?: {
      readonly offset?: bigint;
      readonly nonBlock?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<number>;
  /**
   * Multi-frame write serializing per-inode/OFD mutations across all frames: chooses append
   * placement once, streams bounded chunks without a whole-write buffer, preserves truthful
   * accepted prefixes on mid-stream cancellation/error, and crosses O_SYNC once.
   */
  writeFramed(
    pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
    options?: {
      readonly offset?: bigint;
      readonly stageBuffer?: Uint8Array;
      readonly nonBlock?: boolean;
      readonly signal?: AbortSignal;
      /** Place this write at EOF even when the description lacks `O_APPEND`. */
      readonly append?: boolean;
      /** Receives the description offset after the write, before any other cursor user runs. */
      readonly placed?: (offset: bigint) => void;
    },
  ): Promise<number>;
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>;
  truncate(size: bigint, options?: { readonly growOnly?: boolean }): Promise<void>;
  sync(): Promise<SyncResult>;
  lock(request: LockRequest, holder?: LockHolderOverride): Promise<void>;
  getLock(
    request: Pick<LockRequest, "style" | "type" | "whence" | "start" | "length">,
    holder?: LockHolderOverride,
  ): Promise<LockConflict | undefined>;
  duplicate(caller?: CallerContext): Promise<VfsOpenFile>;
  close(options?: { readonly skipPosixRelease?: boolean }): Promise<void>;
}

export interface VfsRevisionReader {
  readonly version: {
    readonly file: string;
    readonly content: string;
    readonly metadata: string;
  };
  readonly size: bigint;
  read(into: Uint8Array, offset: bigint): Promise<number>;
  close(): Promise<void>;
}

interface OfdMountView {
  readonly id: MountId;
  readonly fsId: string;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
}

export interface SharedOfdState {
  readonly id: bigint;
  readonly mount: OfdMountView;
  readonly inode: InodeId;
  readonly access: OpenOptions["access"];
  append: boolean;
  readonly syncOnWrite: boolean;
  readonly ptyHandle: DevfsPtyHandle | undefined;
  offset: bigint;
  refs: number;
  inFlightOps: number;
  closingFinal: boolean;
  ptyClosePromise: Promise<void> | undefined;
  finalReleaseDone: boolean;
  cursorChain: Promise<void>;
}

/** Per-inode write serializer so multi-frame writes/appends never interleave on the same inode. */
export class InodeWriteSerializer {
  private readonly chains = new Map<string, Promise<void>>();

  run<T>(fsId: string, inode: InodeId, fn: () => Promise<T>): Promise<T> {
    const key = `${fsId}:${inode.toString(16)}`;
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.finally(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return next;
  }
}

export interface OfdHost {
  readonly locks: VfsLockManager;
  readonly inodeWrites: InodeWriteSerializer;
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>;
  notifyNamespaceChange(): void;
  emitWatchMutation(event: MutationWatchEvent): Promise<void>;
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>;
  releaseMountRef(mountId: MountId): Promise<void>;
}

function toInodeStat(record: InodeRecord): InodeStat {
  return {
    kind: record.kind,
    dev: record.dev,
    ino: record.ino,
    nlink: record.nlink,
    size: record.size,
    blocks: record.blocks,
    mode: record.mode,
    uid: record.uid,
    gid: record.gid,
    atimeNs: record.atimeNs,
    mtimeNs: record.mtimeNs,
    ctimeNs: record.ctimeNs,
    inodeSealed: record.inodeSealed,
    treeSealed: record.treeSealed,
    version: {
      file: record.fileIdentity,
      content: record.contentVersion,
      metadata: record.metadataVersion,
    },
  };
}

export function toPathStat(record: InodeRecord, entryVersion: string): PathStat {
  return {
    ...toInodeStat(record),
    version: {
      file: record.fileIdentity,
      content: record.contentVersion,
      metadata: record.metadataVersion,
      entry: entryVersion,
    },
  };
}

function runOnCursorQueue<T>(shared: SharedOfdState, fn: () => Promise<T>): Promise<T> {
  const result = shared.cursorChain.then(fn, fn);
  shared.cursorChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function closePtyOnce(shared: SharedOfdState): Promise<void> {
  if (!shared.ptyHandle) return Promise.resolve();
  if (!shared.ptyClosePromise) {
    shared.ptyClosePromise = Promise.resolve().then(() => shared.ptyHandle!.close());
  }
  return shared.ptyClosePromise;
}

async function finishFinalOfdRelease(host: OfdHost, shared: SharedOfdState): Promise<void> {
  if (!shared.closingFinal || shared.inFlightOps > 0 || shared.finalReleaseDone) return;
  shared.finalReleaseDone = true;
  shared.mount.driver.releaseOpen(shared.inode);
  await host.releaseMountRef(shared.mount.id);
}

export function createOpenFileHandle(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
): VfsOpenFile {
  const fdId = nextFdId++;
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new VfsErrnoError(Errno.EBADF, "File descriptor is closed");
  };
  const lockTarget = () => ({ fsId: shared.mount.fsId, ino: shared.inode });
  const resolveLockHolder = (override?: LockHolderOverride) => ({
    pid: override?.pid ?? caller.pid,
    ofdId: shared.id,
    fdId: override?.fdId ?? fdId,
  });

  const withInFlight = async <T>(fn: () => Promise<T>): Promise<T> => {
    ensureOpen();
    shared.inFlightOps++;
    try {
      return await fn();
    } finally {
      shared.inFlightOps--;
      if (shared.closingFinal && shared.inFlightOps === 0) {
        await finishFinalOfdRelease(host, shared);
      }
    }
  };

  return {
    ofdId: shared.id,
    mountId: shared.mount.id,
    fsId: shared.mount.fsId,
    inode: shared.inode,
    access: shared.access,
    get append(): boolean {
      return shared.append;
    },
    get syncOnWrite(): boolean {
      return shared.syncOnWrite;
    },
    ...(shared.ptyHandle ? { ptyHandle: shared.ptyHandle } : {}),
    setAppend: (value: boolean) => {
      ensureOpen();
      shared.append = value;
    },
    stat: () =>
      withInFlight(async () => {
        const rec = await shared.mount.driver.getattr(caller, shared.inode);
        return toInodeStat(rec);
      }),
    read: (into, opts) => {
      ensureOpen();
      if (shared.access === "write") {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for reading"));
      }
      // PTY endpoints are full-duplex streams; bypass the file-offset queue.
      if (shared.ptyHandle) return withInFlight(() => shared.ptyHandle!.read(into, opts));
      if (opts?.offset !== undefined) {
        return withInFlight(() => readFromOfd(shared, caller, into, opts.offset!));
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, async () => {
          const n = await readFromOfd(shared, caller, into, shared.offset);
          shared.offset += BigInt(n);
          return n;
        }),
      );
    },
    readFramed: (maxBytes, chunkSize, onChunk, opts) => {
      ensureOpen();
      if (shared.access === "write") {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for reading"));
      }
      if (maxBytes <= 0 || chunkSize <= 0) return Promise.resolve(0);
      if (shared.ptyHandle) {
        return withInFlight(() =>
          readPtyFramed(shared.ptyHandle!, Math.min(maxBytes, chunkSize), onChunk, opts),
        );
      }
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          streamFromOfd(
            shared,
            caller,
            opts.offset!,
            maxBytes,
            chunkSize,
            onChunk,
            opts.signal,
            false,
          ),
        );
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          streamFromOfd(
            shared,
            caller,
            shared.offset,
            maxBytes,
            chunkSize,
            onChunk,
            opts?.signal,
            true,
          ),
        ),
      );
    },
    write: (bytes, opts) => {
      ensureOpen();
      if (shared.access === "read") {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for writing"));
      }
      if (shared.ptyHandle) return withInFlight(() => shared.ptyHandle!.write(bytes, opts));
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            writeToOfd(host, shared, caller, bytes, opts.offset),
          ),
        );
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            writeToOfd(host, shared, caller, bytes, undefined),
          ),
        ),
      );
    },
    writeFramed: (pullFrame, opts) => {
      ensureOpen();
      if (shared.access === "read") {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for writing"));
      }
      if (shared.ptyHandle) {
        return withInFlight(() => writePtyFramed(shared.ptyHandle!, pullFrame, opts));
      }
      const stageBuf = opts?.stageBuffer;
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            streamWriteToOfd(host, shared, caller, pullFrame, opts.offset, stageBuf),
          ),
        );
      }
      const append = opts?.append === true;
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, async () => {
            const written = await streamWriteToOfd(
              host,
              shared,
              caller,
              pullFrame,
              undefined,
              stageBuf,
              append,
            );
            opts?.placed?.(shared.offset);
            return written;
          }),
        ),
      );
    },
    seek: (offset, whence) =>
      withInFlight(() =>
        runOnCursorQueue(shared, async () => {
          let next = offset;
          if (whence === "current") {
            next = shared.offset + offset;
          } else if (whence === "end") {
            const { size } = await shared.mount.driver.getattr(caller, shared.inode);
            next = size + offset;
          }
          if (next < 0n) throw new VfsErrnoError(Errno.EINVAL, "Seek before start of file");
          if (next > MAX_I64) throw new VfsErrnoError(Errno.EOVERFLOW, "Seek offset overflows");
          shared.offset = next;
          return next;
        }),
      ),
    truncate: (size, options) =>
      withInFlight(() =>
        host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
          truncateOfd(host, shared, caller, size, options?.growOnly === true),
        ),
      ),
    sync: () =>
      withInFlight(async () => {
        const res = await shared.mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
        if (res.kind === "durable") {
          await host.emitWatchDurable(shared.mount.driver, res);
        }
        return res;
      }),
    lock: async (request, holder) => {
      ensureOpen();
      validateLockAccess(shared.access, request);
      if (request.style === "flock") {
        await host.locks.lock(lockTarget(), resolveLockHolder(holder), request);
        return;
      }
      const { start, length } = await withInFlight(() =>
        resolveLockRequestRange(shared, caller, request),
      );
      ensureOpen();
      await host.locks.lock(lockTarget(), resolveLockHolder(holder), {
        ...request,
        whence: "set",
        start,
        length,
      });
    },
    getLock: async (request, holder) => {
      ensureOpen();
      if (request.style === "flock" || request.type === "unlock") {
        throw new VfsErrnoError(
          Errno.EINVAL,
          "getRecordLock requires posix or ofd read/write lock",
        );
      }
      const { start, length } = await withInFlight(() =>
        resolveLockRequestRange(shared, caller, request),
      );
      ensureOpen();
      return host.locks.getRecordLock(lockTarget(), resolveLockHolder(holder), {
        style: request.style,
        type: request.type,
        start,
        length,
      });
    },
    duplicate: async (dupCaller) => {
      ensureOpen();
      shared.refs++;
      return createOpenFileHandle(host, shared, dupCaller ?? caller);
    },
    close: async (options) => {
      if (closed) return;
      closed = true;
      if (!options?.skipPosixRelease) {
        host.locks.releaseOnFdClose(lockTarget(), resolveLockHolder());
      }
      shared.refs--;
      if (shared.refs > 0) return;
      host.locks.releaseAllForOfd(lockTarget(), shared.id);
      shared.closingFinal = true;
      // Hold an in-flight pin across ptyHandle.close() so a parked read settling mid-close
      // cannot release the mount/driver before endpoint shutdown completes.
      shared.inFlightOps++;
      let closeError: unknown;
      try {
        await closePtyOnce(shared);
      } catch (err) {
        closeError = err;
      } finally {
        shared.inFlightOps--;
        await finishFinalOfdRelease(host, shared);
      }
      if (closeError !== undefined) throw closeError;
    },
  };
}

function validateLockAccess(access: OpenOptions["access"], request: LockRequest): void {
  if (request.style === "flock") return;
  if (request.type === "shared" && access === "write") {
    throw new VfsErrnoError(Errno.EBADF, "Read lock requires readable descriptor");
  }
  if (request.type === "exclusive" && access === "read") {
    throw new VfsErrnoError(Errno.EBADF, "Write lock requires writable descriptor");
  }
}

async function resolveLockBase(
  shared: SharedOfdState,
  caller: CallerContext,
  whence: "set" | "current" | "end",
): Promise<bigint> {
  if (whence === "set") return 0n;
  if (whence === "current") {
    return runOnCursorQueue(shared, async () => shared.offset);
  }
  if (whence === "end") {
    return (await shared.mount.driver.getattr(caller, shared.inode)).size;
  }
  throw new VfsErrnoError(Errno.EINVAL, "Invalid lock whence");
}

async function resolveLockRequestRange(
  shared: SharedOfdState,
  caller: CallerContext,
  request: Pick<LockRequest, "whence" | "start" | "length">,
): Promise<{ readonly start: bigint; readonly length: bigint }> {
  const base = await resolveLockBase(shared, caller, request.whence ?? "set");
  const start = request.start ?? 0n;
  const len = request.length ?? 0n;
  const pos = base + start;
  if (len === 0n) {
    if (pos < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative lock offset");
    if (pos > MAX_LOCK_OFFSET) throw new VfsErrnoError(Errno.EOVERFLOW, "Lock offset overflows");
    return { start: pos, length: 0n };
  }
  const rangeStart = len > 0n ? pos : pos + len;
  const rangeEnd = len > 0n ? pos + len : pos;
  if (rangeStart < 0n || rangeEnd < 0n) {
    throw new VfsErrnoError(Errno.EINVAL, "Negative lock range");
  }
  if (rangeStart > MAX_LOCK_OFFSET || rangeEnd > MAX_LOCK_OFFSET) {
    throw new VfsErrnoError(Errno.EOVERFLOW, "Lock range overflows");
  }
  return { start: rangeStart, length: rangeEnd - rangeStart };
}

async function truncateOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  size: bigint,
  growOnly: boolean,
): Promise<void> {
  if (shared.access === "read") {
    throw new VfsErrnoError(Errno.EINVAL, "Not open for writing");
  }
  assertWritableMount(shared.mount.flags);
  await host.runSerializedMutation(async () => {
    if (growOnly && (await isAlreadyAtLeastSize(shared, caller, size))) return;
    const applied = await shared.mount.driver.apply(caller, {
      kind: "truncate",
      inode: shared.inode,
      size,
    });
    if (!applied.inode) return;
    await host.emitWatchMutation({
      mountId: shared.mount.id,
      driver: shared.mount.driver,
      mutation: applied.mutationSeq,
      kind: "modify",
      entryKind: applied.inode.kind,
      file: applied.inode.fileIdentity,
      inode: shared.inode,
    });
  });
}

async function isAlreadyAtLeastSize(
  shared: SharedOfdState,
  caller: CallerContext,
  size: bigint,
): Promise<boolean> {
  const current = await shared.mount.driver.getattr(caller, shared.inode);
  if (current.kind !== "file") {
    throw new VfsErrnoError(Errno.EINVAL, "Not a regular file");
  }
  assertUnsealedForContent(current);
  if (size < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file size");
  if (size > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File size exceeds maximum");
  return size <= current.size;
}

async function readFromOfd(
  shared: SharedOfdState,
  caller: CallerContext,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  return shared.mount.driver.readRange(caller, shared.inode, offset, into);
}

async function readPtyFramed(
  pty: DevfsPtyHandle,
  cap: number,
  onChunk: (chunk: Uint8Array, isFinal: boolean) => Promise<boolean>,
  opts?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
): Promise<number> {
  const buf = new Uint8Array(cap);
  const n = await pty.read(buf, opts);
  if (n > 0) await onChunk(buf.subarray(0, n), true);
  return n;
}

async function tryCaptureOfdRevision(
  shared: SharedOfdState,
  caller: CallerContext,
): Promise<{ readonly rev: ContentRoot | undefined; readonly owned: boolean }> {
  try {
    const rev = await shared.mount.driver.captureRevision(caller, shared.inode);
    return { rev, owned: true };
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) {
      return { rev: undefined, owned: false };
    }
    throw err;
  }
}

function computeAvailableBytes(
  rev: ContentRoot | undefined,
  startOffset: bigint,
  maxBytes: number,
): number {
  if (!rev) return maxBytes;
  if (startOffset >= rev.size) return 0;
  const rem = rev.size - startOffset;
  const maxBig = BigInt(maxBytes);
  return Number(rem < maxBig ? rem : maxBig);
}

async function streamFromOfd(
  shared: SharedOfdState,
  caller: CallerContext,
  startOffset: bigint,
  maxBytes: number,
  chunkSize: number,
  onChunk: (chunk: Uint8Array, isFinal: boolean) => Promise<boolean>,
  signal: AbortSignal | undefined,
  advanceCursor: boolean,
): Promise<number> {
  if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted");
  const { rev, owned } = await tryCaptureOfdRevision(shared, caller);
  try {
    return await streamFromOfdLoop(
      shared,
      caller,
      rev,
      startOffset,
      maxBytes,
      chunkSize,
      onChunk,
      signal,
      advanceCursor,
    );
  } finally {
    if (owned && rev) shared.mount.driver.releaseRevision(rev);
  }
}

async function streamFromOfdLoop(
  shared: SharedOfdState,
  caller: CallerContext,
  rev: ContentRoot | undefined,
  startOffset: bigint,
  maxBytes: number,
  chunkSize: number,
  onChunk: (chunk: Uint8Array, isFinal: boolean) => Promise<boolean>,
  signal: AbortSignal | undefined,
  advanceCursor: boolean,
): Promise<number> {
  const available = computeAvailableBytes(rev, startOffset, maxBytes);
  if (available === 0) return 0;
  const scratch = new Uint8Array(Math.min(chunkSize, available));
  let totalSent = 0;
  let curOffset = startOffset;
  while (totalSent < available) {
    if (signal?.aborted) {
      if (totalSent > 0) return totalSent;
      throw new VfsErrnoError(Errno.EINTR, "Read interrupted");
    }
    const want = Math.min(available - totalSent, scratch.byteLength);
    const slice = scratch.subarray(0, want);
    const n = rev
      ? await readFromRevision(shared.mount.driver, rev, slice, curOffset)
      : await shared.mount.driver.readRange(caller, shared.inode, curOffset, slice);
    if (n === 0) break;
    const isFinal = totalSent + n >= available || n < want;
    const keepGoing = await onChunk(slice.subarray(0, n), isFinal);
    if (!keepGoing && !isFinal) break;
    totalSent += n;
    curOffset += BigInt(n);
    if (advanceCursor) shared.offset = curOffset;
    if (isFinal) break;
  }
  return totalSent;
}

async function drainPtyFrame(
  pty: DevfsPtyHandle,
  chunk: Uint8Array,
  priorTotal: number,
  opts?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
): Promise<{ readonly written: number; readonly stop: boolean }> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    let n: number;
    try {
      n = await pty.write(chunk.subarray(offset), opts);
    } catch (err) {
      if (priorTotal + offset > 0) return { written: offset, stop: true };
      throw err;
    }
    if (n <= 0) return { written: offset, stop: true };
    offset += n;
    if (opts?.nonBlock && offset < chunk.byteLength) return { written: offset, stop: true };
  }
  return { written: offset, stop: false };
}

async function writePtyFramed(
  pty: DevfsPtyHandle,
  pullFrame: () => Promise<Uint8Array | undefined>,
  opts?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
): Promise<number> {
  let total = 0;
  while (true) {
    let chunk: Uint8Array | undefined;
    try {
      chunk = await pullFrame();
    } catch (err) {
      if (total > 0) return total;
      throw err;
    }
    if (!chunk || chunk.byteLength === 0) break;
    const step = await drainPtyFrame(pty, chunk, total, opts);
    total += step.written;
    if (step.stop) break;
  }
  return total;
}

async function streamWriteToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
  explicitOffset: bigint | undefined,
  stageBuffer: Uint8Array | undefined,
  forceAppend = false,
): Promise<number> {
  if (shared.mount.driver.writeDevice) {
    const rec = await shared.mount.driver.getattr(caller, shared.inode);
    if (rec.kind === "device") {
      return writeDeviceFramed(shared.mount.driver, caller, shared.inode, pullFrame);
    }
  }
  assertWritableMount(shared.mount.flags);
  if (stageBuffer && stageBuffer.byteLength > 0) {
    return stageAndPublishRegularWrite(
      host,
      shared,
      caller,
      pullFrame,
      explicitOffset,
      stageBuffer,
      forceAppend,
    );
  }
  const useAppend = explicitOffset === undefined && (shared.append || forceAppend);
  let baseOffset = explicitOffset ?? shared.offset;
  let totalAccepted = 0;
  let lastApplied: AppliedMutation | undefined;
  const earlierPrefixes: EarlierWritePrefixes | undefined = shared.syncOnWrite ? [] : undefined;

  while (true) {
    const afterWrite = earlierPrefixes ? lastApplied?.writeWatermark : undefined;
    const append = useAppend && totalAccepted === 0;
    let chunk;
    let applied;
    try {
      chunk = await pullFrame();
      if (!chunk || chunk.byteLength === 0) break;
      applied = await applyWriteFrame(host, shared, caller, {
        kind: "write",
        inode: shared.inode,
        offset: baseOffset + BigInt(totalAccepted),
        bytes: chunk,
        append,
        afterWrite,
      });
    } catch (err) {
      if (totalAccepted > 0) break;
      throw err;
    }
    const count = applied.bytesWritten ?? 0;
    if (append) baseOffset = (await readAppendEnd(host, shared, caller, applied)) - BigInt(count);
    if (
      earlierPrefixes &&
      afterWrite &&
      applied.writeWatermark !== undefined &&
      afterWrite !== applied.writeWatermark
    ) {
      // With one barrier in flight, all epochs older than these two have landed.
      earlierPrefixes[1] = earlierPrefixes[0];
      earlierPrefixes[0] = { written: totalAccepted, watermark: afterWrite };
    }
    if (count > 0 && !applied.noMutation) lastApplied = applied;
    totalAccepted += count;
    if (!earlierPrefixes && explicitOffset === undefined) {
      shared.offset = baseOffset + BigInt(totalAccepted);
    }
    if (count < chunk.byteLength) break;
  }

  return finishFramedWrite(host, shared, lastApplied, totalAccepted, earlierPrefixes, {
    baseOffset,
    explicitOffset,
  });
}

async function readAppendEnd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  applied: AppliedMutation,
): Promise<bigint> {
  const knownEnd = applied.newOffset ?? applied.inode?.size;
  if (knownEnd !== undefined) return knownEnd;
  try {
    return (await shared.mount.driver.getattr(caller, shared.inode)).size;
  } catch (error) {
    if (!shared.syncOnWrite || !applied.bytesWritten || applied.noMutation) throw error;
    const driver = shared.mount.driver;
    const synced = await driver.sync(applied.mutationSeq, applied.writeWatermark);
    if (synced.kind === "durable") await host.emitWatchDurable(driver, synced);
    throw error;
  }
}

async function applyWriteFrame(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  operation: Extract<PreparedMutation, { kind: "write" }>,
): Promise<AppliedMutation> {
  return host.runSerializedMutation(async () => {
    const applied = await shared.mount.driver.apply(caller, operation);
    if (!applied.inode || !applied.bytesWritten || applied.noMutation) return applied;
    if (shared.syncOnWrite && applied.writeWatermark) {
      await emitWriteMutation(host, shared, applied);
      return applied;
    }
    host.notifyNamespaceChange();
    return applied;
  });
}

async function stageAndPublishRegularWrite(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
  explicitOffset: bigint | undefined,
  staged: Uint8Array,
  forceAppend: boolean,
): Promise<number> {
  const cap = staged.byteLength;
  let stagedLen = 0;
  while (stagedLen < cap) {
    const dst = staged.subarray(stagedLen);
    const chunk = await pullFrame(dst);
    if (!chunk || chunk.byteLength === 0) break;
    const take = Math.min(chunk.byteLength, cap - stagedLen);
    // Zero-copy when pullFrame wrote directly into `dst`; only copy if caller returned an external slice.
    if (chunk.buffer !== staged.buffer || chunk.byteOffset !== staged.byteOffset + stagedLen) {
      staged.set(take === chunk.byteLength ? chunk : chunk.subarray(0, take), stagedLen);
    }
    stagedLen += take;
  }
  if (stagedLen === 0) return 0;
  return writeToOfd(
    host,
    shared,
    caller,
    staged.subarray(0, stagedLen),
    explicitOffset,
    forceAppend,
  );
}

async function writeDeviceFramed(
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  pullFrame: () => Promise<Uint8Array | undefined>,
): Promise<number> {
  let total = 0;
  while (true) {
    const chunk = await pullFrame();
    if (!chunk || chunk.byteLength === 0) break;
    total += await driver.writeDevice!(caller, inode, chunk);
  }
  return total;
}

interface DurableWritePrefix {
  readonly written: number;
  readonly watermark: Promise<CommitReceipt>;
}

type EarlierWritePrefixes = [newest?: DurableWritePrefix, older?: DurableWritePrefix];

async function finishFramedWrite(
  host: OfdHost,
  shared: SharedOfdState,
  lastApplied: AppliedMutation | undefined,
  totalAccepted: number,
  earlierPrefixes: EarlierWritePrefixes | undefined,
  offset: { readonly baseOffset: bigint; readonly explicitOffset: bigint | undefined },
): Promise<number> {
  if (!lastApplied) return totalAccepted;
  if (!earlierPrefixes || !lastApplied.writeWatermark) {
    await emitWriteMutation(host, shared, lastApplied);
  }
  if (!earlierPrefixes) return totalAccepted;
  const { written, synced } = await syncFramedWrite(
    shared.mount.driver,
    lastApplied,
    totalAccepted,
    earlierPrefixes,
  );
  if (offset.explicitOffset === undefined) shared.offset = offset.baseOffset + BigInt(written);
  if (synced.kind === "durable") await host.emitWatchDurable(shared.mount.driver, synced);
  return written;
}

async function syncFramedWrite(
  driver: FilesystemDriver,
  applied: AppliedMutation,
  written: number,
  earlierPrefixes: readonly (DurableWritePrefix | undefined)[],
): Promise<{ written: number; synced: SyncResult }> {
  try {
    const synced = await driver.sync(applied.mutationSeq, applied.writeWatermark);
    return { written, synced };
  } catch (error) {
    // A prefix from an earlier epoch has already crossed its barrier or rolled back.
    for (const prefix of earlierPrefixes) {
      if (!prefix) break;
      const synced = await prefix.watermark.catch(() => undefined);
      if (synced) return { written: prefix.written, synced };
    }
    throw error;
  }
}

async function emitWriteMutation(
  host: OfdHost,
  shared: SharedOfdState,
  applied: AppliedMutation,
): Promise<void> {
  if (!applied.inode) return;
  await host.emitWatchMutation({
    mountId: shared.mount.id,
    driver: shared.mount.driver,
    mutation: applied.mutationSeq,
    kind: "modify",
    entryKind: applied.inode.kind,
    file: applied.inode.fileIdentity,
    inode: shared.inode,
  });
}

async function writeToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  bytes: Uint8Array,
  explicitOffset: bigint | undefined,
  forceAppend = false,
): Promise<number> {
  if (shared.mount.driver.writeDevice) {
    const rec = await shared.mount.driver.getattr(caller, shared.inode);
    if (rec.kind === "device") {
      return shared.mount.driver.writeDevice(caller, shared.inode, bytes);
    }
  }
  assertWritableMount(shared.mount.flags);
  const useAppend = explicitOffset === undefined && (shared.append || forceAppend);
  const offset = explicitOffset ?? shared.offset;

  const applied = await host.runSerializedMutation(async () => {
    const applied = await shared.mount.driver.apply(caller, {
      kind: "write",
      inode: shared.inode,
      offset,
      bytes,
      append: useAppend,
    });
    const count = applied.bytesWritten ?? 0;
    if (!shared.syncOnWrite && explicitOffset === undefined) {
      shared.offset = applied.newOffset ?? shared.offset + BigInt(count);
    }
    if (count > 0 && !applied.noMutation) await emitWriteMutation(host, shared, applied);
    return applied;
  });

  const written = applied.bytesWritten ?? 0;
  if (!shared.syncOnWrite) return written;
  const synced = await shared.mount.driver.sync(applied.mutationSeq, applied.writeWatermark);
  if (synced.kind === "durable") await host.emitWatchDurable(shared.mount.driver, synced);
  if (explicitOffset === undefined) {
    shared.offset = applied.newOffset ?? shared.offset + BigInt(written);
  }
  return written;
}

export function createRevisionReader(
  driver: FilesystemDriver,
  record: InodeRecord,
  revision: ContentRoot,
  onRelease: () => Promise<void>,
): VfsRevisionReader {
  let closed = false;
  return {
    version: {
      file: record.fileIdentity,
      content: revision.contentVersion,
      metadata: record.metadataVersion,
    },
    size: revision.size,
    read: async (into, offset) => {
      if (closed) throw new VfsErrnoError(Errno.EBADF, "Revision reader closed");
      return readFromRevision(driver, revision, into, offset);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        driver.releaseRevision(revision);
      } finally {
        await onRelease();
      }
    },
  };
}

export async function readFromRevision(
  driver: FilesystemDriver,
  revision: ContentRoot,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset");
  if (into.byteLength === 0 || offset >= revision.size) return 0;
  const available = revision.size - offset;
  const totalToRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
  let written = 0;
  let curOff = offset;
  while (written < totalToRead) {
    const startPage = curOff / BLOCK_SIZE_BIG;
    const pageOff = Number(curOff % BLOCK_SIZE_BIG);
    const remaining = totalToRead - written;
    const pagesNeeded = Math.min(
      MAX_REVISION_BATCH_PAGES,
      Math.ceil((pageOff + remaining) / BLOCK_SIZE),
    );
    const batchMaxBytes = Math.min(remaining, pagesNeeded * BLOCK_SIZE - pageOff);
    const pages = await driver.readPages(revision, startPage, pagesNeeded);
    const copied = copyFromPages(
      pages,
      curOff,
      into.subarray(written, written + batchMaxBytes),
      batchMaxBytes,
    );
    written += copied;
    curOff += BigInt(copied);
  }
  return written;
}

function copyFromPages(
  pages: readonly Uint8Array[],
  offset: bigint,
  into: Uint8Array,
  length: number,
): number {
  let written = 0;
  let pos = offset;
  const firstPage = offset / BLOCK_SIZE_BIG;
  while (written < length) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG - firstPage);
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(length - written, BLOCK_SIZE - pageOff);
    const page = pages[pageIdx];
    if (page) into.set(page.subarray(pageOff, pageOff + chunk), written);
    else into.fill(0, written, written + chunk);
    written += chunk;
    pos += BigInt(chunk);
  }
  return written;
}

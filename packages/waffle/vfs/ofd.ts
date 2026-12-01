import type { DevfsPtyHandle } from "./devfs.js";
import { Errno, VfsErrnoError } from "./errno.js";
import type { VfsLockManager } from "./locks.js";
import { assertWritableMount } from "./permissions.js";
import {
  BLOCK_SIZE,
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
  type SyncResult,
} from "./types.js";
import type { MutationWatchEvent } from "./watch.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);

let nextFdId = 1n;

export interface VfsOpenFile {
  readonly ofdId: bigint;
  readonly mountId: MountId;
  readonly inode: InodeId;
  stat(): Promise<InodeStat>;
  read(into: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>;
  write(bytes: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>;
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>;
  truncate(size: bigint): Promise<void>;
  sync(): Promise<SyncResult>;
  lock(request: LockRequest): Promise<void>;
  getLock(
    request: Pick<LockRequest, "style" | "type" | "start" | "length">,
  ): LockConflict | undefined;
  duplicate(caller?: CallerContext): Promise<VfsOpenFile>;
  close(): Promise<void>;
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

export interface OfdMountView {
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
  readonly append: boolean;
  readonly syncOnWrite: boolean;
  readonly ptyHandle: DevfsPtyHandle | undefined;
  readonly imageRevision: ContentRoot | undefined;
  readonly onReleaseImageLease?: () => Promise<void>;
  offset: bigint;
  refs: number;
  inFlightOps: number;
  closingFinal: boolean;
  ptyClosePromise: Promise<void> | undefined;
  finalReleaseDone: boolean;
  cursorChain: Promise<void>;
}

export interface OfdHost {
  readonly locks: VfsLockManager;
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>;
  emitWatchMutation(event: MutationWatchEvent): Promise<void>;
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>;
  releaseMountRef(mountId: MountId): Promise<void>;
}

export function toInodeStat(record: InodeRecord): InodeStat {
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
  try {
    if (shared.onReleaseImageLease) {
      await shared.onReleaseImageLease();
    } else if (shared.imageRevision) {
      shared.mount.driver.releaseRevision(shared.imageRevision);
    }
  } finally {
    shared.mount.driver.releaseOpen(shared.inode);
    await host.releaseMountRef(shared.mount.id);
  }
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
  const lockHolder = () => ({ pid: caller.pid, ofdId: shared.id, fdId });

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
    inode: shared.inode,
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
      if (shared.ptyHandle) return withInFlight(() => shared.ptyHandle!.read(into));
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
    write: (bytes, opts) => {
      ensureOpen();
      if (shared.access === "read") {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for writing"));
      }
      if (shared.ptyHandle) return withInFlight(() => shared.ptyHandle!.write(bytes));
      if (opts?.offset !== undefined) {
        return withInFlight(() => writeToOfd(host, shared, caller, bytes, opts.offset));
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, () => writeToOfd(host, shared, caller, bytes, undefined)),
      );
    },
    seek: (offset, whence) =>
      withInFlight(() =>
        runOnCursorQueue(shared, async () => {
          const size = shared.imageRevision
            ? shared.imageRevision.size
            : (await shared.mount.driver.getattr(caller, shared.inode)).size;
          let next = offset;
          if (whence === "current") next = shared.offset + offset;
          else if (whence === "end") next = size + offset;
          if (next < 0n) throw new VfsErrnoError(Errno.EINVAL, "Seek before start of file");
          shared.offset = next;
          return next;
        }),
      ),
    truncate: (size) =>
      withInFlight(async () => {
        if (shared.access === "read") {
          throw new VfsErrnoError(Errno.EINVAL, "Not open for writing");
        }
        assertWritableMount(shared.mount.flags);
        await host.runSerializedMutation(async () => {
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
      }),
    sync: () =>
      withInFlight(async () => {
        const res = await shared.mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
        if (res.kind === "durable") {
          await host.emitWatchDurable(shared.mount.driver, res);
        }
        return res;
      }),
    lock: async (request) => {
      ensureOpen();
      validateLockAccess(shared.access, request);
      await host.locks.lock(lockTarget(), lockHolder(), request);
    },
    getLock: (request) => {
      ensureOpen();
      return host.locks.getRecordLock(lockTarget(), lockHolder(), request);
    },
    duplicate: async (dupCaller) => {
      ensureOpen();
      shared.refs++;
      return createOpenFileHandle(host, shared, dupCaller ?? caller);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      host.locks.releaseOnFdClose(lockTarget(), lockHolder());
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

async function readFromOfd(
  shared: SharedOfdState,
  caller: CallerContext,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  if (shared.imageRevision) {
    return readFromRevision(shared.mount.driver, shared.imageRevision, into, offset);
  }
  return shared.mount.driver.readRange(caller, shared.inode, offset, into);
}

async function writeToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  bytes: Uint8Array,
  explicitOffset: bigint | undefined,
): Promise<number> {
  if (shared.mount.driver.writeDevice) {
    const rec = await shared.mount.driver.getattr(caller, shared.inode);
    if (rec.kind === "device") {
      return shared.mount.driver.writeDevice(caller, shared.inode, bytes);
    }
  }
  assertWritableMount(shared.mount.flags);
  const useAppend = explicitOffset === undefined && shared.append;
  const offset = explicitOffset ?? shared.offset;

  const { written, mutationSeq } = await host.runSerializedMutation(async () => {
    const applied = await shared.mount.driver.apply(caller, {
      kind: "write",
      inode: shared.inode,
      offset,
      bytes,
      append: useAppend,
    });
    const count = applied.bytesWritten ?? 0;
    if (explicitOffset === undefined) {
      shared.offset = applied.newOffset ?? shared.offset + BigInt(count);
    }
    if (applied.inode && count > 0 && !applied.noMutation) {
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
    return { written: count, mutationSeq: applied.mutationSeq };
  });

  if (shared.syncOnWrite) {
    const synced = await shared.mount.driver.sync(mutationSeq);
    if (synced.kind === "durable") {
      await host.emitWatchDurable(shared.mount.driver, synced);
    }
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
  const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
  const startPage = offset / BLOCK_SIZE_BIG;
  const endPage = (offset + BigInt(toRead) - 1n) / BLOCK_SIZE_BIG;
  const pages = await driver.readPages(revision, startPage, Number(endPage - startPage) + 1);
  return copyFromPages(pages, offset, into, toRead);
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

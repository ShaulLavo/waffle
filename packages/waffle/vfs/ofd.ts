import type { DevfsPtyHandle } from "./devfs.js";
import { Errno, VfsErrnoError } from "./errno.js";
import type { VfsLockManager } from "./locks.js";
import { assertWritableMount } from "./permissions.js";
import {
  BLOCK_SIZE,
  type CallerContext,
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
import type { VfsWatchManager } from "./watch.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);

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
  offset: bigint;
  refs: number;
}

export interface OfdHost {
  readonly locks: VfsLockManager;
  readonly watches: VfsWatchManager;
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

export function createOpenFileHandle(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
): VfsOpenFile {
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new VfsErrnoError(Errno.EBADF, "File descriptor is closed");
  };
  const lockTarget = () => ({ dev: shared.mount.driver.devId, ino: shared.inode });
  const lockHolder = () => ({ pid: caller.pid, ofdId: shared.id });

  return {
    ofdId: shared.id,
    mountId: shared.mount.id,
    inode: shared.inode,
    stat: async () => {
      ensureOpen();
      const rec = await shared.mount.driver.getattr(caller, shared.inode);
      return toInodeStat(rec);
    },
    read: async (into, opts) => {
      ensureOpen();
      if (shared.access === "write") throw new VfsErrnoError(Errno.EBADF, "Not open for reading");
      if (shared.ptyHandle) return shared.ptyHandle.read(into);
      const offset = opts?.offset ?? shared.offset;
      const n = await shared.mount.driver.readRange(caller, shared.inode, offset, into);
      if (opts?.offset === undefined) shared.offset += BigInt(n);
      return n;
    },
    write: async (bytes, opts) => {
      ensureOpen();
      return writeToOfd(host, shared, caller, bytes, opts?.offset);
    },
    seek: async (offset, whence) => {
      ensureOpen();
      const rec = await shared.mount.driver.getattr(caller, shared.inode);
      let next = offset;
      if (whence === "current") next = shared.offset + offset;
      else if (whence === "end") next = rec.size + offset;
      if (next < 0n) throw new VfsErrnoError(Errno.EINVAL, "Seek before start of file");
      shared.offset = next;
      return next;
    },
    truncate: async (size) => {
      ensureOpen();
      if (shared.access === "read") throw new VfsErrnoError(Errno.EINVAL, "Not open for writing");
      assertWritableMount(shared.mount.flags);
      const applied = await shared.mount.driver.apply(caller, {
        kind: "truncate",
        inode: shared.inode,
        size,
      });
      if (!applied.inode) return;
      await host.watches.emitMutation({
        mountId: shared.mount.id,
        driver: shared.mount.driver,
        mutation: applied.mutationSeq,
        kind: "modify",
        entryKind: applied.inode.kind,
        file: applied.inode.fileIdentity,
        inode: shared.inode,
      });
    },
    sync: async () => {
      ensureOpen();
      const res = await shared.mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
      if (res.kind === "durable") host.watches.emitDurable(shared.mount.id, res);
      return res;
    },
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
      // POSIX rule (§4): closing ANY FD for an inode releases that process's POSIX record locks.
      host.locks.releasePosixLocksForProcessOnInode(lockTarget(), caller.pid);
      shared.refs--;
      if (shared.refs > 0) return;
      host.locks.releaseAllForOfd(lockTarget(), shared.id);
      await shared.ptyHandle?.close();
      shared.mount.driver.releaseOpen(shared.inode);
      await host.releaseMountRef(shared.mount.id);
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

async function writeToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  bytes: Uint8Array,
  explicitOffset: bigint | undefined,
): Promise<number> {
  if (shared.access === "read") throw new VfsErrnoError(Errno.EBADF, "Not open for writing");
  if (shared.ptyHandle) return shared.ptyHandle.write(bytes);
  if (shared.mount.driver.writeDevice) {
    const rec = await shared.mount.driver.getattr(caller, shared.inode);
    if (rec.kind === "device") {
      return shared.mount.driver.writeDevice(caller, shared.inode, bytes);
    }
  }
  assertWritableMount(shared.mount.flags);
  const useAppend = explicitOffset === undefined && shared.append;
  const offset = explicitOffset ?? shared.offset;
  const applied = await shared.mount.driver.apply(caller, {
    kind: "write",
    inode: shared.inode,
    offset,
    bytes,
    append: useAppend,
  });
  const written = applied.bytesWritten ?? 0;
  if (explicitOffset === undefined) {
    shared.offset = applied.newOffset ?? shared.offset + BigInt(written);
  }
  if (shared.syncOnWrite) {
    const synced = await shared.mount.driver.sync(applied.mutationSeq);
    if (synced.kind === "durable") host.watches.emitDurable(shared.mount.id, synced);
  }
  if (applied.inode && written > 0) {
    await host.watches.emitMutation({
      mountId: shared.mount.id,
      driver: shared.mount.driver,
      mutation: applied.mutationSeq,
      kind: "modify",
      entryKind: applied.inode.kind,
      file: applied.inode.fileIdentity,
      inode: shared.inode,
    });
  }
  return written;
}

export function createRevisionReader(
  driver: FilesystemDriver,
  record: InodeRecord,
  revision: ContentRoot,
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
      if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset");
      if (into.byteLength === 0 || offset >= revision.size) return 0;
      const available = revision.size - offset;
      const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
      const startPage = offset / BLOCK_SIZE_BIG;
      const endPage = (offset + BigInt(toRead) - 1n) / BLOCK_SIZE_BIG;
      const pages = await driver.readPages(revision, startPage, Number(endPage - startPage) + 1);
      return copyFromPages(pages, offset, into, toRead);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      driver.releaseRevision(revision);
    },
  };
}

function copyFromPages(
  pages: readonly Uint8Array[],
  offset: bigint,
  into: Uint8Array,
  toRead: number,
): number {
  let written = 0;
  let pos = offset;
  for (const page of pages) {
    if (written >= toRead) break;
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(toRead - written, BLOCK_SIZE - pageOff);
    into.set(page.subarray(pageOff, pageOff + chunk), written);
    written += chunk;
    pos += BigInt(chunk);
  }
  return written;
}

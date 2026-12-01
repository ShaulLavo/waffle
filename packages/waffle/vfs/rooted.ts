import { clampDirPageLimit, encodeBytePath } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import {
  createRevisionReader,
  toPathStat,
  type VfsOpenFile,
  type VfsRevisionReader,
} from "./ofd.js";
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  assertOwnerOrRoot,
  assertWritableMount,
  checkInodeAccess,
  checkStickyRemoval,
  computeCreationAttributes,
  normalizeChmodMode,
} from "./permissions.js";
import {
  DEFAULT_READ_FILE_MAX_BYTES,
  MAX_READ_FILE_MAX_BYTES,
  type BytePath,
  type CallerContext,
  type DirectoryCursor,
  type DirectoryEntry,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type OpenOptions,
  type PathStat,
  type SyncResult,
  type VolumeId,
  type WatchBatch,
} from "./types.js";
import type { MutationWatchEvent, VfsWatchManager } from "./watch.js";

export interface VfsRootedFilesystem {
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly rootInode: InodeId;
  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat>;
  open(path: BytePath, options: OpenOptions): Promise<VfsOpenFile>;
  openRevision(path: BytePath): Promise<VfsRevisionReader>;
  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>;
  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void>;
  link(existing: BytePath, destination: BytePath): Promise<void>;
  linkFrom(source: VfsRootedFilesystem, existing: BytePath, destination: BytePath): Promise<void>;
  symlink(target: BytePath, destination: BytePath): Promise<void>;
  readlink(path: BytePath): Promise<Uint8Array>;
  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion>;
  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void>;
  replaceSymlink(
    path: BytePath,
    target: BytePath,
    options?: { readonly ifVersion?: EntryVersion; readonly exclusive?: boolean },
  ): Promise<EntryVersion>;
  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void>;
  unlink(path: BytePath, options?: { readonly ifVersion?: EntryVersion }): Promise<boolean>;
  rmdir(path: BytePath): Promise<void>;
  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]>;
  watch(options?: {
    readonly recursive?: boolean;
    readonly signal?: AbortSignal;
  }): AsyncIterable<WatchBatch>;
  sync(): Promise<SyncResult>;
  close(): Promise<void>;
}

export interface EntryAnchor {
  readonly parent: InodeId;
  readonly name: Uint8Array;
  readonly expectedEntryVersion: string;
  readonly expectedInode: InodeId;
}

export interface RootedMountView {
  readonly id: MountId;
  readonly driver: FilesystemDriver;
  readonly flags: MountFlags;
  readonly detached: boolean;
  hasChildMount(inode: InodeId): boolean;
}

export interface RootedResolvedTarget {
  readonly inode: InodeRecord;
  readonly entryVersion: string;
  readonly trailingSlash: boolean;
}

export interface RootedParentAndLeaf {
  readonly mountId: MountId;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
}

export interface RootedRegistration {
  readonly ownerToken: symbol;
  readonly mountId: MountId;
  readonly rootInode: InodeId;
  readonly anchors: readonly EntryAnchor[] | undefined;
  readonly caller: CallerContext;
  readonly isClosed: () => boolean;
  readonly assertLive: () => Promise<void>;
}

export interface RootedHost {
  readonly watches: VfsWatchManager;
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>;
  emitWatchMutation(event: MutationWatchEvent): Promise<void>;
  revalidateEntryBoundRoots(driver: FilesystemDriver): Promise<void>;
  resolveRegisteredRoot(handle: VfsRootedFilesystem): RootedRegistration;
  resolveRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    followFinal: boolean,
    absoluteSymlinks: "in-root" | "reject",
    caller: CallerContext,
  ): Promise<RootedResolvedTarget>;
  resolveRootedParent(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    absoluteSymlinks: "in-root" | "reject",
    caller: CallerContext,
  ): Promise<RootedParentAndLeaf>;
  openRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    options: OpenOptions,
    absoluteSymlinks: "in-root" | "reject",
    caller: CallerContext,
    assertLive: () => Promise<void>,
  ): Promise<VfsOpenFile>;
  mkdirRecursiveRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    mode: number,
    absoluteSymlinks: "in-root" | "reject",
    caller: CallerContext,
    assertLive: () => Promise<void>,
  ): Promise<void>;
  retainMountRef(mountId: MountId): void;
  releaseMountRef(mountId: MountId): Promise<void>;
}

export function createRootedHandle(
  host: RootedHost,
  mount: RootedMountView,
  rootInode: InodeId,
  anchors: readonly EntryAnchor[] | undefined,
  absoluteSymlinks: "in-root" | "reject",
  caller: CallerContext,
  ownerToken: symbol,
): { readonly handle: VfsRootedFilesystem; readonly registration: RootedRegistration } {
  let closed = false;

  const assertLive = async (): Promise<void> => {
    if (closed || mount.detached) throw new VfsErrnoError(Errno.ESTALE, "Root capability closed");
    if (!anchors) return;
    await verifyAnchorChain(mount.driver, anchors, caller);
  };

  const resolvePath = (path: BytePath, follow: boolean) =>
    host.resolveRooted(mount.id, rootInode, encodeBytePath(path), follow, absoluteSymlinks, caller);

  const resolveParent = (path: BytePath) =>
    host.resolveRootedParent(mount.id, rootInode, encodeBytePath(path), absoluteSymlinks, caller);

  const commitMutation = async <T>(fn: () => Promise<T>): Promise<T> =>
    host.runSerializedMutation(async () => {
      await assertLive();
      const result = await fn();
      await host.revalidateEntryBoundRoots(mount.driver);
      return result;
    });

  const rooted: VfsRootedFilesystem = {
    mountId: mount.id,
    volume: mount.driver.volumeId,
    rootInode,
    stat: async (path, options) => {
      await assertLive();
      const target = await resolvePath(path, options?.follow ?? true);
      return toPathStat(target.inode, target.entryVersion);
    },
    open: async (path, options) => {
      await assertLive();
      const wantsWrite =
        options.access === "write" ||
        options.access === "readwrite" ||
        Boolean(options.create) ||
        Boolean(options.truncate);
      // Rooted writes refuse following a final symlink by default unless explicitly opted in.
      const effectiveOptions: OpenOptions =
        options.noFollow === undefined && wantsWrite ? { ...options, noFollow: true } : options;
      return host.openRooted(
        mount.id,
        rootInode,
        encodeBytePath(path),
        effectiveOptions,
        absoluteSymlinks,
        caller,
        assertLive,
      );
    },
    openRevision: async (path) => {
      await assertLive();
      const target = await resolvePath(path, true);
      if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
      host.retainMountRef(mount.id);
      try {
        const rev = await mount.driver.captureRevision(caller, target.inode.ino);
        return createRevisionReader(mount.driver, target.inode, rev, () =>
          host.releaseMountRef(mount.id),
        );
      } catch (err) {
        await host.releaseMountRef(mount.id);
        throw err;
      }
    },
    readFile: async (path, options) => {
      await assertLive();
      const maxBytes = validateReadFileMaxBytes(options?.maxBytes);
      const target = await resolvePath(path, true);
      if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
      if (target.inode.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      const size = Number(target.inode.size);
      const buf = new Uint8Array(size);
      const n = await mount.driver.readRange(caller, target.inode.ino, 0n, buf);
      return {
        bytes: n === buf.byteLength ? buf : buf.subarray(0, n),
        version: toPathStat(target.inode, target.entryVersion).version,
      };
    },
    mkdir: async (path, options) => {
      assertWritableMount(mount.flags);
      const raw = encodeBytePath(path);
      const mode = options?.mode ?? 0o777;
      if (options?.recursive) {
        await host.mkdirRecursiveRooted(
          mount.id,
          rootInode,
          raw,
          mode,
          absoluteSymlinks,
          caller,
          assertLive,
        );
        return;
      }
      await commitMutation(async () => {
        const { parent, leaf } = await resolveParent(path);
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const attrs = computeCreationAttributes(caller, parent, mode, "directory");
        const applied = await mount.driver.apply(caller, {
          kind: "create",
          parent: parent.ino,
          name: leaf,
          nodeKind: "directory",
          mode: attrs.mode,
          uid: attrs.uid,
          gid: attrs.gid,
          exclusive: true,
          expectParentRevision: parent.dirRevision,
        });
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "create",
          entryKind: "directory",
          file: applied.inode!.fileIdentity,
          inode: applied.inode!.ino,
          parentInode: parent.ino,
          name: leaf,
        });
      });
    },
    link: async (existing, destination) => rooted.linkFrom(rooted, existing, destination),
    linkFrom: async (source, existing, destination) => {
      assertWritableMount(mount.flags);
      const srcReg = host.resolveRegisteredRoot(source);
      if (srcReg.mountId !== mount.id) {
        throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink is forbidden");
      }
      await commitMutation(async () => {
        await srcReg.assertLive();
        const srcStat = await source.stat(existing, { follow: false });
        const { parent, leaf, trailingSlash } = await resolveParent(destination);
        if (trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Hardlink destination cannot have trailing slash");
        }
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const applied = await mount.driver.apply(caller, {
          kind: "link",
          parent: parent.ino,
          name: leaf,
          targetIno: srcStat.ino,
          expectParentRevision: parent.dirRevision,
        });
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "create",
          entryKind: applied.inode!.kind,
          file: applied.inode!.fileIdentity,
          inode: applied.inode!.ino,
          parentInode: parent.ino,
          name: leaf,
        });
      });
    },
    symlink: async (target, destination) => {
      assertWritableMount(mount.flags);
      const targetBytes = encodeBytePath(target);
      if (targetBytes.byteLength === 0) {
        throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
      }
      await commitMutation(async () => {
        const { parent, leaf, trailingSlash } = await resolveParent(destination);
        if (trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Symlink destination cannot have trailing slash");
        }
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const attrs = computeCreationAttributes(caller, parent, 0o777, "symlink");
        const applied = await mount.driver.apply(caller, {
          kind: "symlink",
          parent: parent.ino,
          name: leaf,
          target: targetBytes,
          uid: attrs.uid,
          gid: attrs.gid,
          expectParentRevision: parent.dirRevision,
        });
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "create",
          entryKind: "symlink",
          file: applied.inode!.fileIdentity,
          inode: applied.inode!.ino,
          parentInode: parent.ino,
          name: leaf,
        });
      });
    },
    readlink: async (path) => {
      await assertLive();
      const target = await resolvePath(path, false);
      const res = await mount.driver.readlink(caller, target.inode.ino);
      return res.target;
    },
    chmod: async (path, mode, options) => {
      assertWritableMount(mount.flags);
      return commitMutation(async () => {
        const target = await resolvePath(path, true);
        assertOwnerOrRoot(caller, target.inode);
        assertVersionMatches(
          toPathStat(target.inode, target.entryVersion).version,
          options?.ifVersion,
        );
        const normalizedMode = normalizeChmodMode(caller, target.inode, mode);
        const applied = await mount.driver.apply(caller, {
          kind: "chmod",
          inode: target.inode.ino,
          mode: normalizedMode,
          expectMetadata: options?.ifVersion?.metadata,
          expectContent: options?.ifVersion?.content,
        });
        const updated = applied.inode!;
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "metadata",
          entryKind: updated.kind,
          file: updated.fileIdentity,
          inode: updated.ino,
        });
        return toPathStat(updated, target.entryVersion).version;
      });
    },
    setTimes: async (path, times, options) => {
      assertWritableMount(mount.flags);
      await commitMutation(async () => {
        const target = await resolvePath(path, options?.follow ?? true);
        assertOwnerOrRoot(caller, target.inode);
        const applied = await mount.driver.apply(caller, {
          kind: "setTimes",
          inode: target.inode.ino,
          atimeNs: times.atimeNs,
          mtimeNs: times.mtimeNs,
        });
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "metadata",
          entryKind: applied.inode!.kind,
          file: applied.inode!.fileIdentity,
          inode: applied.inode!.ino,
        });
      });
    },
    replaceSymlink: async (path, target, options) => {
      assertWritableMount(mount.flags);
      if (options?.ifVersion && options.exclusive) {
        throw new VfsErrnoError(Errno.EINVAL, "ifVersion and exclusive are mutually exclusive");
      }
      const targetBytes = encodeBytePath(target);
      if (targetBytes.byteLength === 0) {
        throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
      }
      return commitMutation(async () => {
        const { parent, leaf, trailingSlash } = await resolveParent(path);
        if (trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot have trailing slash");
        }
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const existing = await mount.driver.lookup(caller, parent.ino, leaf);
        if (existing) {
          if (existing.inode.kind === "directory") {
            throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink");
          }
          checkStickyRemoval(caller, parent, existing.inode);
        } else if (options?.ifVersion) {
          throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
        }
        const attrs = computeCreationAttributes(caller, parent, 0o777, "symlink");
        const applied = await mount.driver.apply(caller, {
          kind: "replaceSymlink",
          parent: parent.ino,
          name: leaf,
          target: targetBytes,
          uid: attrs.uid,
          gid: attrs.gid,
          exclusive: Boolean(options?.exclusive),
          expectEntry: options?.ifVersion,
          expectTargetIno: existing ? existing.inode.ino : null,
        });
        const created = applied.inode!;
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: applied.replacedInode ? "modify" : "create",
          entryKind: "symlink",
          file: created.fileIdentity,
          inode: created.ino,
          parentInode: parent.ino,
          name: leaf,
        });
        return toPathStat(created, applied.entryVersion!).version;
      });
    },
    rename: async (from, to, options) => {
      assertWritableMount(mount.flags);
      await commitMutation(async () => {
        const src = await resolveParent(from);
        const dst = await resolveParent(to);
        if (src.mountId !== dst.mountId) {
          throw new VfsErrnoError(Errno.EXDEV, "Cross-mount rename");
        }
        checkInodeAccess(caller, src.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        checkInodeAccess(caller, dst.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const srcLookup = await mount.driver.lookup(caller, src.parent.ino, src.leaf);
        if (!srcLookup) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
        if (src.trailingSlash && srcLookup.inode.kind !== "directory") {
          throw new VfsErrnoError(Errno.ENOTDIR, "Rename source trailing slash requires directory");
        }
        if (mount.hasChildMount(srcLookup.inode.ino)) {
          throw new VfsErrnoError(Errno.EBUSY, "Cannot rename active mountpoint");
        }
        checkStickyRemoval(caller, src.parent, srcLookup.inode);
        const dstLookup = await mount.driver.lookup(caller, dst.parent.ino, dst.leaf);
        if (dst.trailingSlash && srcLookup.inode.kind !== "directory") {
          throw new VfsErrnoError(Errno.ENOTDIR, "Rename destination trailing slash requires dir");
        }
        if (dstLookup) {
          if (mount.hasChildMount(dstLookup.inode.ino)) {
            throw new VfsErrnoError(Errno.EBUSY, "Cannot replace active mountpoint");
          }
          checkStickyRemoval(caller, dst.parent, dstLookup.inode);
        }
        const applied = await mount.driver.apply(caller, {
          kind: "rename",
          fromParent: src.parent.ino,
          fromName: src.leaf,
          toParent: dst.parent.ino,
          toName: dst.leaf,
          noReplace: Boolean(options?.noReplace),
          exchange: Boolean(options?.exchange),
          expectSrcIno: srcLookup.inode.ino,
          expectDstIno: dstLookup ? dstLookup.inode.ino : null,
        });
        if (applied.noMutation) return;
        const moved = applied.inode!;
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "rename",
          entryKind: moved.kind,
          file: moved.fileIdentity,
          inode: moved.ino,
          fromParentInode: src.parent.ino,
          fromName: src.leaf,
          parentInode: dst.parent.ino,
          name: dst.leaf,
          ...(applied.exchangedInode
            ? {
                exchanged: {
                  entryKind: applied.exchangedInode.kind,
                  file: applied.exchangedInode.fileIdentity,
                  inode: applied.exchangedInode.ino,
                },
              }
            : {}),
        });
      });
    },
    unlink: async (path, options) => {
      assertWritableMount(mount.flags);
      return commitMutation(async () => {
        const { parent, leaf, trailingSlash } = await resolveParent(path);
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const existing = await mount.driver.lookup(caller, parent.ino, leaf);
        if (!existing) {
          if (options?.ifVersion) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
          if (trailingSlash) throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
          return false;
        }
        if (trailingSlash) {
          throw new VfsErrnoError(
            existing.inode.kind === "directory" ? Errno.EISDIR : Errno.ENOTDIR,
            "Cannot unlink path with trailing slash",
          );
        }
        if (existing.inode.kind === "directory") {
          throw new VfsErrnoError(Errno.EISDIR, "Cannot unlink a directory");
        }
        checkStickyRemoval(caller, parent, existing.inode);
        const applied = await mount.driver.apply(caller, {
          kind: "unlink",
          parent: parent.ino,
          name: leaf,
          expectEntry: options?.ifVersion,
          expectTargetIno: existing.inode.ino,
        });
        if (!applied.removed || !applied.inode) return false;
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "remove",
          entryKind: applied.inode.kind,
          file: applied.inode.fileIdentity,
          inode: applied.inode.ino,
          parentInode: parent.ino,
          name: leaf,
        });
        return true;
      });
    },
    rmdir: async (path) => {
      assertWritableMount(mount.flags);
      await commitMutation(async () => {
        const { parent, leaf } = await resolveParent(path);
        checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
        const existing = await mount.driver.lookup(caller, parent.ino, leaf);
        if (!existing) throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist");
        checkStickyRemoval(caller, parent, existing.inode);
        if (mount.hasChildMount(existing.inode.ino)) {
          throw new VfsErrnoError(Errno.EBUSY, "Cannot remove active mountpoint");
        }
        const applied = await mount.driver.apply(caller, {
          kind: "rmdir",
          parent: parent.ino,
          name: leaf,
          expectTargetIno: existing.inode.ino,
        });
        await host.emitWatchMutation({
          mountId: mount.id,
          driver: mount.driver,
          mutation: applied.mutationSeq,
          kind: "remove",
          entryKind: "directory",
          file: applied.inode!.fileIdentity,
          inode: applied.inode!.ino,
          parentInode: parent.ino,
          name: leaf,
        });
      });
    },
    readdir: (path, options) => {
      const requested = options?.pageEntries ?? 128;
      if (!Number.isFinite(requested) || requested < 1) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid pageEntries");
      }
      const pageEntries = clampDirPageLimit(requested);
      return createReaddirIterable(
        host,
        mount,
        () => resolvePath(path, true),
        pageEntries,
        assertLive,
        caller,
      );
    },
    watch: (options) => {
      if (closed || mount.detached) {
        throw new VfsErrnoError(Errno.ESTALE, "Root capability closed");
      }
      host.retainMountRef(mount.id);
      return host.watches.subscribe({
        mountId: mount.id,
        driver: mount.driver,
        rootInode,
        ownerToken,
        recursive: options?.recursive ?? true,
        signal: options?.signal,
        onDispose: () => {
          void host.releaseMountRef(mount.id);
        },
      }).iterable;
    },
    sync: async () => {
      await assertLive();
      const res = await mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
      if (res.kind === "durable") host.watches.emitDurableForDriver(mount.driver, res);
      return res;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      host.watches.closeOwner(ownerToken);
      mount.driver.releaseOpen(rootInode);
      await host.releaseMountRef(mount.id);
    },
  };

  const registration: RootedRegistration = {
    ownerToken,
    mountId: mount.id,
    rootInode,
    anchors,
    caller,
    isClosed: () => closed,
    assertLive,
  };
  return { handle: rooted, registration };
}

export async function verifyAnchorChain(
  driver: FilesystemDriver,
  anchors: readonly EntryAnchor[],
  caller: CallerContext,
): Promise<void> {
  for (const anchor of anchors) {
    const cur = await driver.lookup(caller, anchor.parent, anchor.name);
    if (
      !cur ||
      cur.inode.ino !== anchor.expectedInode ||
      cur.entryVersion !== anchor.expectedEntryVersion
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Entry-bound root or ancestor moved or replaced");
    }
  }
}

function validateReadFileMaxBytes(requested: number | undefined): number {
  const maxBytes = requested ?? DEFAULT_READ_FILE_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_READ_FILE_MAX_BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid maxBytes (${maxBytes})`);
  }
  return maxBytes;
}

function assertVersionMatches(actual: EntryVersion, expected: EntryVersion | undefined): void {
  if (!expected) return;
  if (
    actual.file !== expected.file ||
    actual.entry !== expected.entry ||
    actual.content !== expected.content ||
    actual.metadata !== expected.metadata
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
  }
}

function createReaddirIterable(
  host: RootedHost,
  mount: RootedMountView,
  resolveDir: () => Promise<RootedResolvedTarget>,
  pageEntries: number,
  assertLive: () => Promise<void>,
  caller: CallerContext,
): AsyncIterable<readonly DirectoryEntry[]> {
  return {
    [Symbol.asyncIterator]: () =>
      new BoundedReaddirIterator(host, mount, resolveDir, pageEntries, assertLive, caller),
  };
}

class BoundedReaddirIterator implements AsyncIterator<readonly DirectoryEntry[]> {
  private cursor: DirectoryCursor | undefined = {};
  private dirInode: InodeId | undefined;
  private retained = false;
  private finished = false;

  constructor(
    private readonly host: RootedHost,
    private readonly mount: RootedMountView,
    private readonly resolveDir: () => Promise<RootedResolvedTarget>,
    private readonly pageEntries: number,
    private readonly assertLive: () => Promise<void>,
    private readonly caller: CallerContext,
  ) {}

  async next(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    if (this.finished || !this.cursor) return { value: undefined, done: true };
    try {
      await this.assertLive();
      await this.ensureOpened();
      const page = await this.mount.driver.readDirectory(
        this.caller,
        this.dirInode!,
        this.cursor,
        this.pageEntries,
      );
      this.cursor = page.done ? undefined : page.nextCursor;
      if (page.done) await this.cleanup();
      if (page.entries.length === 0 && page.done) return { value: undefined, done: true };
      return { value: page.entries, done: false };
    } catch (err) {
      await this.cleanup();
      throw err;
    }
  }

  async return(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    await this.cleanup();
    return { value: undefined, done: true };
  }

  private async ensureOpened(): Promise<void> {
    if (this.dirInode !== undefined) return;
    const target = await this.resolveDir();
    if (target.inode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    }
    checkInodeAccess(this.caller, target.inode, ACCESS_READ, this.mount.flags);
    this.dirInode = target.inode.ino;
    this.host.retainMountRef(this.mount.id);
    this.mount.driver.retainOpen(this.dirInode);
    this.retained = true;
  }

  private async cleanup(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    if (this.cursor) {
      this.mount.driver.closeDirectoryCursor?.(this.cursor);
      this.cursor = undefined;
    }
    if (!this.retained) return;
    this.retained = false;
    if (this.dirInode !== undefined) this.mount.driver.releaseOpen(this.dirInode);
    await this.host.releaseMountRef(this.mount.id);
  }
}

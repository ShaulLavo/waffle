import { encodeBytePath, parseBytePath } from "./bytes.js";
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
} from "./permissions.js";
import {
  DEFAULT_READ_FILE_MAX_BYTES,
  type BytePath,
  type CallerContext,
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
import type { VfsWatchManager } from "./watch.js";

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
}

export interface RootedParentAndLeaf {
  readonly mountId: MountId;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
}

export interface RootedHost {
  readonly watches: VfsWatchManager;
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
  ): Promise<VfsOpenFile>;
  mkdirRecursiveRooted(
    mountId: MountId,
    rootInode: InodeId,
    components: readonly Uint8Array[],
    mode: number,
    caller: CallerContext,
  ): Promise<void>;
  releaseMountRef(mountId: MountId): Promise<void>;
}

export function createRootedHandle(
  host: RootedHost,
  mount: RootedMountView,
  rootInode: InodeId,
  anchors: readonly EntryAnchor[] | undefined,
  absoluteSymlinks: "in-root" | "reject",
  caller: CallerContext,
): VfsRootedFilesystem {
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
      return host.openRooted(
        mount.id,
        rootInode,
        encodeBytePath(path),
        options,
        absoluteSymlinks,
        caller,
      );
    },
    openRevision: async (path) => {
      await assertLive();
      const target = await resolvePath(path, true);
      if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
      const rev = await mount.driver.captureRevision(caller, target.inode.ino);
      return createRevisionReader(mount.driver, target.inode, rev);
    },
    readFile: async (path, options) => {
      await assertLive();
      const maxBytes = options?.maxBytes ?? DEFAULT_READ_FILE_MAX_BYTES;
      if (maxBytes < 0 || !Number.isFinite(maxBytes)) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid maxBytes");
      }
      const target = await resolvePath(path, true);
      if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
      checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
      if (target.inode.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      const buf = new Uint8Array(Number(target.inode.size));
      const n = await mount.driver.readRange(caller, target.inode.ino, 0n, buf);
      return {
        bytes: n === buf.byteLength ? buf : buf.subarray(0, n),
        version: toPathStat(target.inode, target.entryVersion).version,
      };
    },
    mkdir: async (path, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const raw = encodeBytePath(path);
      const mode = options?.mode ?? 0o777;
      if (options?.recursive) {
        await host.mkdirRecursiveRooted(
          mount.id,
          rootInode,
          parseBytePath(raw).components,
          mode,
          caller,
        );
        return;
      }
      const { parent, leaf } = await resolveParent(path);
      checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const attrs = computeCreationAttributes(caller, parent, mode, true);
      const applied = await mount.driver.apply(caller, {
        kind: "create",
        parent: parent.ino,
        name: leaf,
        nodeKind: "directory",
        mode: attrs.mode,
        uid: attrs.uid,
        gid: attrs.gid,
        exclusive: true,
      });
      await host.watches.emitMutation({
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
    },
    link: async (existing, destination) => rooted.linkFrom(rooted, existing, destination),
    linkFrom: async (source, existing, destination) => {
      await assertLive();
      assertWritableMount(mount.flags);
      if (source.mountId !== mount.id) {
        throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink is forbidden");
      }
      const srcStat = await source.stat(existing, { follow: false });
      const { parent, leaf } = await resolveParent(destination);
      checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const applied = await mount.driver.apply(caller, {
        kind: "link",
        parent: parent.ino,
        name: leaf,
        targetIno: srcStat.ino,
      });
      await host.watches.emitMutation({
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
    },
    symlink: async (target, destination) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const targetBytes = encodeBytePath(target);
      if (targetBytes.byteLength === 0)
        throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
      const { parent, leaf } = await resolveParent(destination);
      checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const applied = await mount.driver.apply(caller, {
        kind: "symlink",
        parent: parent.ino,
        name: leaf,
        target: targetBytes,
        uid: caller.uid,
        gid: caller.gid,
      });
      await host.watches.emitMutation({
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
    },
    readlink: async (path) => {
      await assertLive();
      const target = await resolvePath(path, false);
      const res = await mount.driver.readlink(caller, target.inode.ino);
      return res.target;
    },
    chmod: async (path, mode, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const target = await resolvePath(path, true);
      assertOwnerOrRoot(caller, target.inode);
      assertVersionMatches(
        toPathStat(target.inode, target.entryVersion).version,
        options?.ifVersion,
      );
      const applied = await mount.driver.apply(caller, {
        kind: "chmod",
        inode: target.inode.ino,
        mode,
        expectMetadata: options?.ifVersion?.metadata,
        expectContent: options?.ifVersion?.content,
      });
      const updated = applied.inode!;
      await host.watches.emitMutation({
        mountId: mount.id,
        driver: mount.driver,
        mutation: applied.mutationSeq,
        kind: "metadata",
        entryKind: updated.kind,
        file: updated.fileIdentity,
        inode: updated.ino,
      });
      return toPathStat(updated, target.entryVersion).version;
    },
    setTimes: async (path, times, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const target = await resolvePath(path, options?.follow ?? true);
      assertOwnerOrRoot(caller, target.inode);
      const applied = await mount.driver.apply(caller, {
        kind: "setTimes",
        inode: target.inode.ino,
        atimeNs: times.atimeNs,
        mtimeNs: times.mtimeNs,
      });
      await host.watches.emitMutation({
        mountId: mount.id,
        driver: mount.driver,
        mutation: applied.mutationSeq,
        kind: "metadata",
        entryKind: applied.inode!.kind,
        file: applied.inode!.fileIdentity,
        inode: applied.inode!.ino,
      });
    },
    replaceSymlink: async (path, target, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      if (options?.ifVersion && options.exclusive) {
        throw new VfsErrnoError(Errno.EINVAL, "ifVersion and exclusive are mutually exclusive");
      }
      const targetBytes = encodeBytePath(target);
      if (targetBytes.byteLength === 0)
        throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
      const { parent, leaf } = await resolveParent(path);
      checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const applied = await mount.driver.apply(caller, {
        kind: "replaceSymlink",
        parent: parent.ino,
        name: leaf,
        target: targetBytes,
        uid: caller.uid,
        gid: caller.gid,
        exclusive: Boolean(options?.exclusive),
        expectEntry: options?.ifVersion,
      });
      const created = applied.inode!;
      await host.watches.emitMutation({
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
    },
    rename: async (from, to, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const src = await resolveParent(from);
      const dst = await resolveParent(to);
      if (src.mountId !== dst.mountId) throw new VfsErrnoError(Errno.EXDEV, "Cross-mount rename");
      checkInodeAccess(caller, src.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      checkInodeAccess(caller, dst.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const srcLookup = await mount.driver.lookup(caller, src.parent.ino, src.leaf);
      if (!srcLookup) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
      checkStickyRemoval(caller, src.parent, srcLookup.inode);
      const dstLookup = await mount.driver.lookup(caller, dst.parent.ino, dst.leaf);
      if (dstLookup) checkStickyRemoval(caller, dst.parent, dstLookup.inode);
      const applied = await mount.driver.apply(caller, {
        kind: "rename",
        fromParent: src.parent.ino,
        fromName: src.leaf,
        toParent: dst.parent.ino,
        toName: dst.leaf,
        noReplace: Boolean(options?.noReplace),
        exchange: Boolean(options?.exchange),
      });
      const moved = applied.inode!;
      await host.watches.emitMutation({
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
      });
    },
    unlink: async (path, options) => {
      await assertLive();
      assertWritableMount(mount.flags);
      const { parent, leaf } = await resolveParent(path);
      checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
      const existing = await mount.driver.lookup(caller, parent.ino, leaf);
      if (!existing) {
        if (options?.ifVersion) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
        return false;
      }
      checkStickyRemoval(caller, parent, existing.inode);
      const applied = await mount.driver.apply(caller, {
        kind: "unlink",
        parent: parent.ino,
        name: leaf,
        expectEntry: options?.ifVersion?.entry,
        expectFile: options?.ifVersion?.file,
      });
      if (!applied.removed || !applied.inode) return false;
      await host.watches.emitMutation({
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
    },
    rmdir: async (path) => {
      await assertLive();
      assertWritableMount(mount.flags);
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
      });
      await host.watches.emitMutation({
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
    },
    readdir: (path, options) => {
      const pageEntries = Math.max(1, options?.pageEntries ?? 128);
      return createReaddirIterable(
        mount,
        () => resolvePath(path, true),
        pageEntries,
        assertLive,
        caller,
      );
    },
    watch: (options) =>
      host.watches.subscribe({
        mountId: mount.id,
        driver: mount.driver,
        rootInode,
        recursive: options?.recursive ?? true,
        signal: options?.signal,
      }).iterable,
    sync: async () => {
      await assertLive();
      const res = await mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
      if (res.kind === "durable") host.watches.emitDurable(mount.id, res);
      return res;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      mount.driver.releaseOpen(rootInode);
      await host.releaseMountRef(mount.id);
    },
  };
  return rooted;
}

async function verifyAnchorChain(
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
  mount: RootedMountView,
  resolveDir: () => Promise<RootedResolvedTarget>,
  pageEntries: number,
  assertLive: () => Promise<void>,
  caller: CallerContext,
): AsyncIterable<readonly DirectoryEntry[]> {
  return {
    [Symbol.asyncIterator]: () => {
      let cookie: bigint | undefined = 0n;
      let dirInode: InodeId | undefined;
      return {
        next: async () => {
          await assertLive();
          if (cookie === undefined) return { value: undefined, done: true };
          if (dirInode === undefined) {
            const target = await resolveDir();
            if (target.inode.kind !== "directory") {
              throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
            }
            checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
            dirInode = target.inode.ino;
          }
          const page = await mount.driver.readDirectory(caller, dirInode, { cookie }, pageEntries);
          cookie = page.done ? undefined : page.nextCookie;
          if (page.entries.length === 0 && page.done) return { value: undefined, done: true };
          return { value: page.entries, done: false };
        },
      };
    },
  };
}

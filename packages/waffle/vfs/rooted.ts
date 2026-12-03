import {
  clampDirPageLimit,
  encodeBytePath,
  parseBytePath,
  validateSymlinkTarget,
} from "./bytes.js";
import { Sha256Hasher } from "./diskfs/crc32.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js";
import {
  createRevisionReader,
  readFromRevision,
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
  MAX_DIR_PAGE_ENTRIES,
  MAX_READ_FILE_MAX_BYTES,
  SYMLOOP_MAX,
  type BytePath,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type OpenOptions,
  type PathStat,
  type RootOptions,
  type RootSymlinkPolicy,
  type RootedCommonOperations,
  type VolumeId,
} from "./types.js";
import type { MutationWatchEvent, VfsWatchManager } from "./watch.js";

export interface VfsRootedFilesystem extends RootedCommonOperations {
  readonly mountId: MountId;
  readonly rootInode: InodeId;
  open(path: BytePath, options: OpenOptions): Promise<VfsOpenFile>;
  openRevision(path: BytePath): Promise<VfsRevisionReader>;
  readdirPage(
    path: BytePath,
    options?: { readonly afterName?: Uint8Array; readonly pageEntries?: number },
  ): Promise<DirectoryPage>;
  linkFrom(source: VfsRootedFilesystem, existing: BytePath, destination: BytePath): Promise<void>;
  replaceSymlink(
    path: BytePath,
    target: BytePath,
    options?: { readonly ifVersion?: EntryVersion; readonly exclusive?: boolean },
  ): Promise<EntryVersion>;
  renameFrom(
    source: VfsRootedFilesystem,
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void>;
}

/**
 * Narrow read/traverse/enumerate directory capability exposed for `waffle:resources` preopens
 * (Spec §11.3). Intentionally omits every write, create, unlink, rename, and chmod operation.
 */
export interface ReadOnlyResourceRoot {
  readonly mountId: MountId;
  readonly volume: VolumeId;
  readonly rootInode: InodeId;
  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat>;
  openReadOnly(
    path: BytePath,
    options?: { readonly noFollow?: boolean; readonly directory?: boolean },
  ): Promise<VfsOpenFile>;
  openRevision(path: BytePath): Promise<VfsRevisionReader>;
  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>;
  readlink(path: BytePath): Promise<Uint8Array>;
  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]>;
  readdirPage(
    path: BytePath,
    options?: { readonly afterName?: Uint8Array; readonly pageEntries?: number },
  ): Promise<DirectoryPage>;
  close(): Promise<void>;
}

/** Wrap a `VfsRootedFilesystem` in a strict read-only capability object with zero write authority. */
export function createReadOnlyResourceRoot(root: VfsRootedFilesystem): ReadOnlyResourceRoot {
  return Object.freeze({
    mountId: root.mountId,
    volume: root.volume,
    rootInode: root.rootInode,
    stat: (path: BytePath, options?: { readonly follow?: boolean }) => root.stat(path, options),
    openReadOnly: (
      path: BytePath,
      options?: { readonly noFollow?: boolean; readonly directory?: boolean },
    ) =>
      root.open(path, {
        access: "read",
        create: false,
        truncate: false,
        append: false,
        ...(options?.noFollow !== undefined ? { noFollow: options.noFollow } : {}),
        ...(options?.directory !== undefined ? { directory: options.directory } : {}),
      }),
    openRevision: (path: BytePath) => root.openRevision(path),
    readFile: (path: BytePath, options?: { readonly maxBytes?: number }) =>
      root.readFile(path, options),
    readlink: (path: BytePath) => root.readlink(path),
    readdir: (path: BytePath, options?: { readonly pageEntries?: number }) =>
      root.readdir(path, options),
    readdirPage: (
      path: BytePath,
      options?: { readonly afterName?: Uint8Array; readonly pageEntries?: number },
    ) => root.readdirPage(path, options),
    close: () => root.close(),
  });
}

/** The walk policy a `RootOptions` asks for. */
export function rootSymlinkPolicy(options: RootOptions): RootSymlinkPolicy {
  if (options.symlinks === "reject") return "reject-all";
  return options.absoluteSymlinks ?? "in-root";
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
  /** Directories of this mount's driver that a mount covers, with how many mounts cover each. */
  readonly coveredBackingDirs: ReadonlyMap<InodeId, number>;
  hasViewChildMount(inode: InodeId): boolean;
}

export interface RootedResolvedTarget {
  readonly inode: InodeRecord;
  readonly entryVersion: string;
  readonly trailingSlash: boolean;
}

export interface RootedPublishContext {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
  readonly linkChainTag: string;
  emitMutation(
    kind: "create" | "modify" | "remove",
    entryKind: InodeRecord["kind"],
    inode: InodeId,
    fileIdentity: string,
    mutationSeq: bigint,
    parentInode: InodeId,
    name: Uint8Array,
  ): Promise<void>;
}

const MAX_INLINE_LINK_CHAIN_CHARS = 512;
const utf8ChainEncoder = new TextEncoder();

/**
 * Bound symlink-chain entry-version tags so deep symlink chains with long volume IDs stay well
 * below Diskfs B+tree leaf limits while still detecting any mutation to any symlink in the chain.
 */
export function compactLinkChainTag(rawChain: string): string {
  if (!rawChain || rawChain.length <= MAX_INLINE_LINK_CHAIN_CHARS) return rawChain;
  const hasher = new Sha256Hasher();
  hasher.update(utf8ChainEncoder.encode(rawChain));
  const hex = Array.from(hasher.digest(), (b) => b.toString(16).padStart(2, "0")).join("");
  return `>chain:${hex}`;
}

/** Follow final symlink chain for rooted publish operations (bounded by SYMLOOP_MAX). */
export async function followPublishFinalSymlinks<
  T extends {
    readonly driver: FilesystemDriver;
    readonly parent: InodeRecord;
    readonly leaf: Uint8Array;
    readonly trailingSlash: boolean;
    readonly linkChainTag: string;
  },
>(
  initial: T,
  caller: CallerContext,
  absoluteSymlinks: RootSymlinkPolicy,
  resolveNext: (cur: T, target: Uint8Array) => Promise<T>,
): Promise<T> {
  let cur = initial;
  let chain = cur.linkChainTag;
  let hops = 0;
  while (true) {
    const found = await cur.driver.lookup(caller, cur.parent.ino, cur.leaf);
    if (!found || found.inode.kind !== "symlink") {
      return { ...cur, linkChainTag: compactLinkChainTag(chain) };
    }
    if (absoluteSymlinks === "reject-all") {
      throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy");
    }
    hops++;
    if (hops > SYMLOOP_MAX) {
      throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links");
    }
    const link = await cur.driver.readlink(caller, found.inode.ino);
    if (link.magicLink) throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden");
    const linkParsed = parseBytePath(link.target);
    if (linkParsed.absolute && absoluteSymlinks === "reject") {
      throw new VfsErrnoError(Errno.EACCES, "Absolute symlink rejected by root policy");
    }
    if (linkParsed.components.length === 0) {
      throw new VfsErrnoError(Errno.EISDIR, "Symlink resolves to directory");
    }
    chain += `>${found.entryVersion}`;
    cur = await resolveNext(cur, link.target);
    chain += cur.linkChainTag;
  }
}

interface RootedParentAndLeaf {
  readonly mountId: MountId;
  readonly parent: InodeRecord;
  readonly leaf: Uint8Array;
  readonly trailingSlash: boolean;
  readonly linkChainTag: string;
}

export interface RootedRegistration {
  readonly ownerToken: symbol;
  readonly mountId: MountId;
  readonly rootInode: InodeId;
  readonly anchors: readonly EntryAnchor[] | undefined;
  readonly absoluteSymlinks: RootSymlinkPolicy;
  readonly caller: CallerContext;
  readonly isClosed: () => boolean;
  readonly markExpired: () => void;
  readonly assertLive: () => Promise<void>;
}

export interface RootedHost {
  readonly watches: VfsWatchManager;
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>;
  emitWatchMutation(event: MutationWatchEvent): Promise<void>;
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>;
  revalidateEntryBoundRoots(driver: FilesystemDriver): Promise<void>;
  resolveRegisteredRoot(handle: VfsRootedFilesystem): RootedRegistration;
  resolveRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    followFinal: boolean,
    absoluteSymlinks: RootSymlinkPolicy,
    caller: CallerContext,
  ): Promise<RootedResolvedTarget>;
  resolveRootedParent(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    absoluteSymlinks: RootSymlinkPolicy,
    caller: CallerContext,
  ): Promise<RootedParentAndLeaf>;
  openRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    options: OpenOptions,
    absoluteSymlinks: RootSymlinkPolicy,
    caller: CallerContext,
    assertLive: () => Promise<void>,
  ): Promise<VfsOpenFile>;
  mkdirRecursiveRooted(
    mountId: MountId,
    rootInode: InodeId,
    rawPath: Uint8Array,
    mode: number,
    absoluteSymlinks: RootSymlinkPolicy,
    caller: CallerContext,
    assertLive: () => Promise<void>,
  ): Promise<void>;
  retainMountRef(mountId: MountId): void;
  releaseMountRef(mountId: MountId): Promise<void>;
}

function matchAndUnwrapEntryCondition(
  rawEntryVersion: string,
  linkChainTag: string,
  expected: EntryVersion | undefined,
): EntryVersion | undefined {
  if (!expected) return undefined;
  const fullEntry = linkChainTag ? `${rawEntryVersion}${linkChainTag}` : rawEntryVersion;
  if (fullEntry !== expected.entry) {
    throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
  }
  return { ...expected, entry: rawEntryVersion };
}

function formatEntryWithChain(rawEntryVersion: string, linkChainTag: string): string {
  return linkChainTag ? `${rawEntryVersion}${linkChainTag}` : rawEntryVersion;
}

export function createRootedHandle(
  host: RootedHost,
  mount: RootedMountView,
  rootInode: InodeId,
  anchors: readonly EntryAnchor[] | undefined,
  absoluteSymlinks: RootSymlinkPolicy,
  caller: CallerContext,
  ownerToken: symbol,
): { readonly handle: VfsRootedFilesystem; readonly registration: RootedRegistration } {
  let closed = false;
  let expired = false;

  const assertLive = async (): Promise<void> => {
    if (closed || expired || mount.detached) {
      throw new VfsErrnoError(Errno.ESTALE, "Root capability closed or expired");
    }
    if (!anchors) return;
    try {
      await verifyAnchorChain(mount.driver, anchors, caller);
    } catch (err) {
      expired = true;
      host.watches.expireOwner(ownerToken, "replaced");
      throw err;
    }
  };

  const resolvePath = (path: BytePath, follow: boolean) =>
    host.resolveRooted(mount.id, rootInode, encodeBytePath(path), follow, absoluteSymlinks, caller);

  const resolveParent = (path: BytePath) =>
    host.resolveRootedParent(mount.id, rootInode, encodeBytePath(path), absoluteSymlinks, caller);

  // A no-follow remove walks its parent path under the refuse-all policy, so no link anywhere in
  // the path is followed. It may fail after removing some entries, so roots revalidate either way.
  const removeTree = (path: BytePath): Promise<boolean> =>
    host.runSerializedMutation(async () => {
      await assertLive();
      const raw = encodeBytePath(path);
      const parent = await host.resolveRootedParent(mount.id, rootInode, raw, "reject-all", caller);
      try {
        return await applyRemoveTree(host, mount, parent, caller);
      } finally {
        await host.revalidateEntryBoundRoots(mount.driver);
      }
    });

  const commitMutation = <T>(fn: () => Promise<T>): Promise<T> =>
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
      return readFileAtomically(mount, target, maxBytes, caller);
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
      await commitMutation(() => applyMkdir(host, mount, resolveParent, path, mode, caller));
    },
    link: (existing, destination) => rooted.linkFrom(rooted, existing, destination),
    linkFrom: async (source, existing, destination) => {
      assertWritableMount(mount.flags);
      const srcReg = host.resolveRegisteredRoot(source);
      if (srcReg.mountId !== mount.id) {
        throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink is forbidden");
      }
      await commitMutation(async () => {
        await srcReg.assertLive();
        const srcStat = await source.stat(existing, { follow: false });
        // A socket name is its listener's address, so it has exactly one (docs/unix-sockets.md).
        if (srcStat.kind === "socket") {
          throw new VfsErrnoError(Errno.ENOTSUP, "Hard links to sockets are not supported");
        }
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
      validateSymlinkTarget(targetBytes);
      await commitMutation(() =>
        applySymlink(host, mount, resolveParent, targetBytes, destination, caller),
      );
    },
    readlink: async (path) => {
      await assertLive();
      const target = await resolvePath(path, false);
      return (await mount.driver.readlink(caller, target.inode.ino)).target;
    },
    chmod: async (path, mode, options) => {
      assertWritableMount(mount.flags);
      return commitMutation(() =>
        applyChmod(host, mount, resolvePath, path, mode, options?.ifVersion, caller),
      );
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
      validateSymlinkTarget(targetBytes);
      return commitMutation(() =>
        applyReplaceSymlink(host, mount, resolveParent, path, targetBytes, options, caller),
      );
    },
    rename: async (from, to, options) => {
      assertWritableMount(mount.flags);
      await commitMutation(() =>
        applyRename(host, mount, resolveParent, resolveParent, from, to, options, caller),
      );
    },
    renameFrom: async (source, from, to, options) => {
      assertWritableMount(mount.flags);
      await commitMutation(async () => {
        const srcReg = host.resolveRegisteredRoot(source);
        await srcReg.assertLive();
        if (srcReg.mountId !== mount.id) {
          throw new VfsErrnoError(Errno.EXDEV, "Cross-mount rename");
        }
        const resolveSrcParent = (path: BytePath) =>
          host.resolveRootedParent(
            srcReg.mountId,
            srcReg.rootInode,
            encodeBytePath(path),
            absoluteSymlinks,
            caller,
          );
        await applyRename(host, mount, resolveSrcParent, resolveParent, from, to, options, caller);
      });
    },
    unlink: async (path, options) => {
      assertWritableMount(mount.flags);
      if (options?.recursive) {
        if (options.ifVersion) {
          throw new VfsErrnoError(Errno.EINVAL, "ifVersion cannot be combined with recursive");
        }
        return removeTree(path);
      }
      return commitMutation(() =>
        applyUnlink(host, mount, resolveParent, path, options?.ifVersion, caller),
      );
    },
    rmdir: async (path) => {
      assertWritableMount(mount.flags);
      await commitMutation(() => applyRmdir(host, mount, resolveParent, path, caller));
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
    readdirPage: async (path, options) => {
      const requested = options?.pageEntries ?? 128;
      if (!Number.isFinite(requested) || requested < 1) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid pageEntries");
      }
      const pageEntries = clampDirPageLimit(requested);
      await assertLive();
      const target = await resolvePath(path, true);
      if (target.inode.kind !== "directory") {
        throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
      }
      checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
      const cursor: DirectoryCursor = options?.afterName ? { afterName: options.afterName } : {};
      const page = await mount.driver.readDirectory(caller, target.inode.ino, cursor, pageEntries);
      if (page.nextCursor?.handleId !== undefined) {
        mount.driver.closeDirectoryCursor?.(page.nextCursor);
      }
      const last = page.entries[page.entries.length - 1];
      const nextCursor = !page.done && last ? { afterName: new Uint8Array(last.name) } : undefined;
      return { entries: page.entries, nextCursor, done: page.done };
    },
    watch: (options) => {
      if (closed || expired || mount.detached) {
        throw new VfsErrnoError(Errno.ESTALE, "Root capability closed or expired");
      }
      host.retainMountRef(mount.id);
      return host.watches.subscribe({
        mountId: mount.id,
        driver: mount.driver,
        rootInode,
        ownerToken,
        recursive: options?.recursive ?? true,
        signal: options?.signal,
        isCoveredInView: (ino) => mount.hasViewChildMount(ino),
        onDispose: () => {
          void host.releaseMountRef(mount.id);
        },
      }).iterable;
    },
    sync: async () => {
      await assertLive();
      const res = await mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
      if (res.kind === "durable") await host.emitWatchDurable(mount.driver, res);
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
    absoluteSymlinks,
    caller,
    isClosed: () => closed,
    markExpired: () => {
      expired = true;
    },
    assertLive,
  };
  return { handle: rooted, registration };
}

export interface FusedReadStream {
  readonly size: bigint;
  readonly version: EntryVersion;
  readChunk(into: Uint8Array, offset: bigint): Promise<number>;
  close(): Promise<void>;
}

async function tryCaptureRevisionOrUndefined(
  mount: RootedMountView,
  caller: CallerContext,
  ino: InodeId,
) {
  try {
    return await mount.driver.captureRevision(caller, ino);
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) return undefined;
    throw err;
  }
}

function createRevisionBackedStream(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  rev: ContentRoot,
  releaseMountOnce: () => Promise<void>,
): FusedReadStream {
  let closed = false;
  return {
    size: rev.size,
    version: {
      file: target.inode.fileIdentity,
      entry: target.entryVersion,
      content: rev.contentVersion,
      metadata: rev.metadataVersion,
    },
    readChunk: (into, offset) => readFromRevision(mount.driver, rev, into, offset),
    close: async () => {
      if (closed) return;
      closed = true;
      mount.driver.releaseRevision(rev);
      await releaseMountOnce();
    },
  };
}

async function createVersionedFallbackSnapshot(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
  releaseMountOnce: () => Promise<void>,
): Promise<FusedReadStream> {
  // Non-revision virtual fallback is capped to <= 64 KiB and verified against before/after metadata!
  const cap = Math.min(maxBytes, 65_536);
  const before = await mount.driver.getattr(caller, target.inode.ino);
  if (before.size > BigInt(cap)) {
    throw new VfsErrnoError(Errno.ERANGE, `Fallback snapshot exceeds ceiling (${cap})`);
  }
  const snapBuf = new Uint8Array(Number(before.size));
  const snapLen = await mount.driver.readRange(caller, target.inode.ino, 0n, snapBuf);
  const after = await mount.driver.getattr(caller, target.inode.ino);
  if (
    after.contentVersion !== before.contentVersion ||
    after.metadataVersion !== before.metadataVersion
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "File changed while capturing non-revision snapshot");
  }
  const snapshot = snapLen === snapBuf.byteLength ? snapBuf : snapBuf.subarray(0, snapLen);
  await releaseMountOnce();
  return {
    size: BigInt(snapshot.byteLength),
    version: toPathStat(after, target.entryVersion).version,
    readChunk: async (into, offset) => {
      const start = Number(offset);
      if (start >= snapshot.byteLength) return 0;
      const n = Math.min(into.byteLength, snapshot.byteLength - start);
      into.set(snapshot.subarray(start, start + n), 0);
      return n;
    },
    close: async () => {},
  };
}

/**
 * Open a single-revision streaming reader for the fused readFile RPC (Spec §10.2).
 * Revision-capable drivers stream directly from one pinned revision (zero whole-file buffers);
 * non-revision virtual drivers capture a bounded <=64 KiB version-verified snapshot.
 */
export async function openFusedRevisionStream(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
  onReleaseMount: () => Promise<void>,
): Promise<FusedReadStream> {
  let mountReleased = false;
  const releaseMountOnce = async (): Promise<void> => {
    if (mountReleased) return;
    mountReleased = true;
    await onReleaseMount();
  };
  if (target.inode.kind !== "file") {
    await releaseMountOnce();
    throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
  }
  try {
    checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
    const rev = await tryCaptureRevisionOrUndefined(mount, caller, target.inode.ino);
    if (rev) {
      if (rev.size > BigInt(maxBytes)) {
        mount.driver.releaseRevision(rev);
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      return createRevisionBackedStream(mount, target, rev, releaseMountOnce);
    }
    return await createVersionedFallbackSnapshot(mount, target, maxBytes, caller, releaseMountOnce);
  } catch (err) {
    await releaseMountOnce();
    throw err;
  }
}

async function readFileAtomically(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
  if (target.inode.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
  checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags);
  try {
    const rev = await mount.driver.captureRevision(caller, target.inode.ino);
    try {
      if (rev.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      const buf = new Uint8Array(Number(rev.size));
      const n = await readFromRevision(mount.driver, rev, buf, 0n);
      return {
        bytes: n === buf.byteLength ? buf : buf.subarray(0, n),
        version: {
          file: target.inode.fileIdentity,
          entry: target.entryVersion,
          content: rev.contentVersion,
          metadata: rev.metadataVersion,
        },
      };
    } finally {
      mount.driver.releaseRevision(rev);
    }
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ENOTSUP) throw err;
  }
  if (target.inode.size > BigInt(maxBytes)) {
    throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
  }
  const buf = new Uint8Array(Number(target.inode.size));
  const n = await mount.driver.readRange(caller, target.inode.ino, 0n, buf);
  return {
    bytes: n === buf.byteLength ? buf : buf.subarray(0, n),
    version: toPathStat(target.inode, target.entryVersion).version,
  };
}

async function applyMkdir(
  host: RootedHost,
  mount: RootedMountView,
  resolveParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  path: BytePath,
  mode: number,
  caller: CallerContext,
): Promise<void> {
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
}

async function applySymlink(
  host: RootedHost,
  mount: RootedMountView,
  resolveParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  targetBytes: Uint8Array,
  destination: BytePath,
  caller: CallerContext,
): Promise<void> {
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
}

async function applyChmod(
  host: RootedHost,
  mount: RootedMountView,
  resolvePath: (path: BytePath, follow: boolean) => Promise<RootedResolvedTarget>,
  path: BytePath,
  mode: number,
  ifVersion: EntryVersion | undefined,
  caller: CallerContext,
): Promise<EntryVersion> {
  const target = await resolvePath(path, true);
  assertOwnerOrRoot(caller, target.inode);
  assertVersionMatches(toPathStat(target.inode, target.entryVersion).version, ifVersion);
  const normalizedMode = normalizeChmodMode(caller, target.inode, mode);
  const applied = await mount.driver.apply(caller, {
    kind: "chmod",
    inode: target.inode.ino,
    mode: normalizedMode,
    expectMetadata: ifVersion?.metadata,
    expectContent: ifVersion?.content,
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
}

async function applyReplaceSymlink(
  host: RootedHost,
  mount: RootedMountView,
  resolveParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  path: BytePath,
  targetBytes: Uint8Array,
  options: { readonly ifVersion?: EntryVersion; readonly exclusive?: boolean } | undefined,
  caller: CallerContext,
): Promise<EntryVersion> {
  const { parent, leaf, trailingSlash, linkChainTag } = await resolveParent(path);
  if (trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot have trailing slash");
  }
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  const existing = await mount.driver.lookup(caller, parent.ino, leaf);
  if (existing && existing.inode.kind === "directory") {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink");
  }
  if (existing) checkStickyRemoval(caller, parent, existing.inode);
  else if (options?.ifVersion) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");

  const driverCondition = existing
    ? matchAndUnwrapEntryCondition(existing.entryVersion, linkChainTag, options?.ifVersion)
    : undefined;
  const attrs = computeCreationAttributes(caller, parent, 0o777, "symlink");
  const applied = await mount.driver.apply(caller, {
    kind: "replaceSymlink",
    parent: parent.ino,
    name: leaf,
    target: targetBytes,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: Boolean(options?.exclusive),
    expectEntry: driverCondition,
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
  return toPathStat(created, formatEntryWithChain(applied.entryVersion!, linkChainTag)).version;
}

async function applyRename(
  host: RootedHost,
  mount: RootedMountView,
  resolveSrcParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  resolveDstParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  from: BytePath,
  to: BytePath,
  options: { readonly noReplace?: boolean; readonly exchange?: boolean } | undefined,
  caller: CallerContext,
): Promise<void> {
  const src = await resolveSrcParent(from);
  const dst = await resolveDstParent(to);
  if (src.mountId !== dst.mountId) throw new VfsErrnoError(Errno.EXDEV, "Cross-mount rename");
  checkInodeAccess(caller, src.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  checkInodeAccess(caller, dst.parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  const srcLookup = await mount.driver.lookup(caller, src.parent.ino, src.leaf);
  if (!srcLookup) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
  if (src.trailingSlash && srcLookup.inode.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Rename source trailing slash requires directory");
  }
  if (mount.coveredBackingDirs.has(srcLookup.inode.ino)) {
    throw new VfsErrnoError(Errno.EBUSY, "Cannot rename active mountpoint");
  }
  checkStickyRemoval(caller, src.parent, srcLookup.inode);

  const dstLookup = await mount.driver.lookup(caller, dst.parent.ino, dst.leaf);
  validateRenameDest(
    mount,
    dst,
    srcLookup.inode,
    dstLookup?.inode,
    Boolean(options?.exchange),
    caller,
  );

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
}

function validateRenameDest(
  mount: RootedMountView,
  dst: RootedParentAndLeaf,
  srcInode: InodeRecord,
  dstInode: InodeRecord | undefined,
  exchange: boolean,
  caller: CallerContext,
): void {
  if (dst.trailingSlash && exchange && dstInode && dstInode.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Exchange destination trailing slash requires dir");
  }
  if (dst.trailingSlash && !exchange && srcInode.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Rename destination trailing slash requires dir");
  }
  if (!dstInode) return;
  if (mount.coveredBackingDirs.has(dstInode.ino)) {
    throw new VfsErrnoError(Errno.EBUSY, "Cannot replace active mountpoint");
  }
  checkStickyRemoval(caller, dst.parent, dstInode);
}

async function applyUnlink(
  host: RootedHost,
  mount: RootedMountView,
  resolveParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  path: BytePath,
  ifVersion: EntryVersion | undefined,
  caller: CallerContext,
): Promise<boolean> {
  const { parent, leaf, trailingSlash, linkChainTag } = await resolveParent(path);
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  const existing = await mount.driver.lookup(caller, parent.ino, leaf);
  if (!existing) {
    if (ifVersion) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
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
  const driverCondition = matchAndUnwrapEntryCondition(
    existing.entryVersion,
    linkChainTag,
    ifVersion,
  );
  const applied = await mount.driver.apply(caller, {
    kind: "unlink",
    parent: parent.ino,
    name: leaf,
    expectEntry: driverCondition,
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
}

async function applyRmdir(
  host: RootedHost,
  mount: RootedMountView,
  resolveParent: (path: BytePath) => Promise<RootedParentAndLeaf>,
  path: BytePath,
  caller: CallerContext,
): Promise<void> {
  const { parent, leaf } = await resolveParent(path);
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  const existing = await mount.driver.lookup(caller, parent.ino, leaf);
  if (!existing) throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist");
  checkStickyRemoval(caller, parent, existing.inode);
  if (mount.coveredBackingDirs.has(existing.inode.ino)) {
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
}

/** `unlink(path, { recursive: true })`: remove an entry and, for a directory, everything under it. */
async function applyRemoveTree(
  host: RootedHost,
  mount: RootedMountView,
  { parent, leaf, trailingSlash }: RootedParentAndLeaf,
  caller: CallerContext,
): Promise<boolean> {
  const existing = await mount.driver.lookup(caller, parent.ino, leaf);
  if (!existing) return false;
  if (trailingSlash && existing.inode.kind !== "directory") {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
  }
  if (existing.inode.kind === "directory") await assertNoMountWithin(mount, existing.inode.ino);
  await removeTreeEntry(host, mount, parent, leaf, existing.inode, caller);
  return true;
}

/** Refuse before removing anything when a mount covers the directory or one below it. */
async function assertNoMountWithin(mount: RootedMountView, dir: InodeId): Promise<void> {
  for (const covered of mount.coveredBackingDirs.keys()) {
    if (await isDirectoryWithin(mount.driver, covered, dir)) {
      throw new VfsErrnoError(Errno.EBUSY, "Cannot remove a tree that contains a mountpoint");
    }
  }
}

/** Walk `dir`'s parent chain to its top, however deep, stopping if it ever revisits a directory. */
async function isDirectoryWithin(
  driver: FilesystemDriver,
  dir: InodeId,
  ancestor: InodeId,
): Promise<boolean> {
  const visited = new Set<InodeId>();
  let cur: InodeId | undefined = dir;
  while (cur !== undefined && !visited.has(cur)) {
    if (cur === ancestor) return true;
    visited.add(cur);
    cur = (await driver.getDirectoryParent(cur))?.parent;
  }
  return false;
}

/**
 * Remove one entry by `(parent inode, name)`, children first for a directory. Children are found
 * by inode, never by path, so a symlink anywhere in the tree is unlinked and never followed.
 */
async function removeTreeEntry(
  host: RootedHost,
  mount: RootedMountView,
  parent: InodeRecord,
  name: Uint8Array,
  inode: InodeRecord,
  caller: CallerContext,
): Promise<void> {
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags);
  checkStickyRemoval(caller, parent, inode);
  const isDirectory = inode.kind === "directory";
  if (isDirectory) await removeTreeChildren(host, mount, inode, caller);
  const applied = await mount.driver.apply(caller, {
    kind: isDirectory ? "rmdir" : "unlink",
    parent: parent.ino,
    name,
    expectTargetIno: inode.ino,
  });
  await host.emitWatchMutation({
    mountId: mount.id,
    driver: mount.driver,
    mutation: applied.mutationSeq,
    kind: "remove",
    entryKind: inode.kind,
    file: inode.fileIdentity,
    inode: inode.ino,
    parentInode: parent.ino,
    name,
  });
}

async function removeTreeChildren(
  host: RootedHost,
  mount: RootedMountView,
  dir: InodeRecord,
  caller: CallerContext,
): Promise<void> {
  if (mount.coveredBackingDirs.has(dir.ino)) {
    throw new VfsErrnoError(Errno.EBUSY, "Cannot remove active mountpoint");
  }
  checkInodeAccess(caller, dir, ACCESS_READ, mount.flags);
  // Every listed entry is removed or the walk throws, so each page starts from the top again.
  for (;;) {
    const entries = await readTreeHead(mount, dir, caller);
    if (entries.length === 0) return;
    await removeTreePage(host, mount, dir, entries, caller);
  }
}

/** The first page of a directory, read live where the driver can, so listing needs no space. */
async function readTreeHead(
  mount: RootedMountView,
  dir: InodeRecord,
  caller: CallerContext,
): Promise<readonly DirectoryEntry[]> {
  if (mount.driver.readDirectoryHead) {
    return mount.driver.readDirectoryHead(dir.ino, MAX_DIR_PAGE_ENTRIES);
  }
  const page = await mount.driver.readDirectory(caller, dir.ino, {}, MAX_DIR_PAGE_ENTRIES);
  if (page.nextCursor) mount.driver.closeDirectoryCursor?.(page.nextCursor);
  return page.entries;
}

async function removeTreePage(
  host: RootedHost,
  mount: RootedMountView,
  dir: InodeRecord,
  entries: readonly DirectoryEntry[],
  caller: CallerContext,
): Promise<void> {
  for (const entry of entries) {
    const child = await mount.driver.lookup(caller, dir.ino, entry.name);
    if (!child) throw new VfsErrnoError(Errno.ESTALE, "Directory changed during removal");
    await removeTreeEntry(host, mount, dir, entry.name, child.inode, caller);
  }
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
  private opChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: RootedHost,
    private readonly mount: RootedMountView,
    private readonly resolveDir: () => Promise<RootedResolvedTarget>,
    private readonly pageEntries: number,
    private readonly assertLive: () => Promise<void>,
    private readonly caller: CallerContext,
  ) {}

  next(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    return this.runSerialized(() => this.nextInner());
  }

  return(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    return this.runSerialized(async () => {
      await this.cleanup();
      return { value: undefined, done: true };
    });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opChain.then(fn, fn);
    this.opChain = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private async nextInner(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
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

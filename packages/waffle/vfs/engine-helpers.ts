import { isDot, isDotDot, joinPathComponents, parseBytePath, validateEntryName } from "./bytes.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { type OpenIntent, refusesDirectoryOpen } from "../core/control/open-rules.js"
import type { SharedOfdState, VfsOpenFile } from "./ofd.js"
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  assertUnsealedDirectory,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js"
import {
  compactLinkChainTag,
  verifyAnchorChain,
  type EntryAnchor,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js"
import {
  WatchChangeKind,
  MutationKind,
  SYMLOOP_MAX,
  type CallerContext,
  type DescriptionAccess,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type MountType,
  type OpenOptions,
  type RootSymlinkPolicy,
  RootBinding,
} from "./types.js"
import type { MutationWatchEvent, VfsWatchManager } from "./watch.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import { TtyDeviceKind } from "../core/filesystem.js"

/** Minimal structural mount view used by pure mount-tree walk helpers. */
export interface WalkableMountNode {
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  readonly parentMount: WalkableMountNode | undefined
  readonly coveredInode: InodeId | undefined
  readonly detached?: boolean
}

export interface DriverAttachment {
  readonly fsId: string
  readonly driver: FilesystemDriver
  readonly coveredInodes: Map<InodeId, number>
  refCount: number
  released: boolean
  unsubRollback?: () => void
}

export interface MountNode {
  readonly id: MountId
  readonly mountKey: number
  readonly type: MountType
  readonly driverRef: DriverAttachment
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  readonly retainsRootInode: boolean
  readonly flags: MountFlags
  readonly mountPath: Uint8Array
  readonly parentMount: MountNode | undefined
  readonly coveredInode: InodeId | undefined
  readonly children: Map<InodeId, MountNode>
  detached: boolean
  unmounting: boolean
  refCount: number
}

export type UnifiedResolveResult =
  | {
      readonly kind: "existing"
      readonly mount: MountNode
      readonly inode: InodeRecord
      readonly entryVersion: string
      readonly linkChainTag: string
      readonly trailingSlash: boolean
    }
  | {
      readonly kind: "missing"
      readonly mount: MountNode
      readonly parent: InodeRecord
      readonly leaf: Uint8Array
      readonly linkChainTag: string
      readonly trailingSlash: boolean
    }

export type ExistingTarget = Extract<UnifiedResolveResult, { readonly kind: "existing" }>

export interface ResolvePolicy {
  readonly caller: CallerContext
  readonly startMount: MountNode
  readonly startDir: InodeId
  readonly rootMount: MountNode
  readonly rootDir: InodeId
  readonly followFinal: boolean
  readonly allowMissingLeaf: boolean
  readonly createMissingDirsMode?: number
  readonly dryRunCreateDirs?: boolean
  readonly checkDirectoryComponents?: boolean
  readonly confineToMount: boolean
  readonly rejectDotDotEscape?: boolean
  readonly allowMagicLinks: boolean
  /** Symlink policy for the walk; `"reject-eperm"` is the WASI preopen variant of `"reject"`. */
  readonly absoluteSymlinks: RootSymlinkPolicy | "reject-eperm"
  readonly onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void
  /** Optional observer receiving the final named leaf's parent mount, inode, and name. */
  readonly onFinalParent?: (mount: MountNode, ino: InodeId, leaf: Uint8Array) => void
}

/** Retained mount + directory inode handle backing process `cwd` across renames and unlinks. */
export interface RetainedDirRef {
  readonly mountId: MountId
  readonly dirIno: InodeId
}

/** The file an `O_TRUNC` open reached, emptied once the open is made. */
export interface OpenTruncation {
  readonly mount: MountNode
  readonly inode: InodeRecord
  readonly caller: CallerContext
}

export interface WasiEngineHost {
  resolve(rawPath: Uint8Array, policy: ResolvePolicy): Promise<UnifiedResolveResult>
  openUnder(rawPath: Uint8Array, options: OpenOptions, policy: ResolvePolicy): Promise<VfsOpenFile>
  policyFor(
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
    rooted?: boolean,
  ): ResolvePolicy
  getMount(mountId: MountId): MountNode | undefined
  retainMountRef(mountId: MountId): void
  releaseMountRef(mountId: MountId): Promise<void>
  createOfd(
    mount: MountNode,
    inode: InodeRecord,
    options: OpenOptions,
    caller: CallerContext,
    description: DescriptionAccess | undefined,
  ): VfsOpenFile
  emitMutation(event: MutationWatchEvent): Promise<void>
  runMutation<T>(fn: () => Promise<T>): Promise<T>
  /** Empty the file an `O_TRUNC` open reached; a failure closes `file` and throws. */
  truncateOpened(file: VfsOpenFile, target: OpenTruncation): Promise<VfsOpenFile>
  openParentRoot(
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd?: RetainedDirRef,
    rooted?: boolean,
  ): Promise<{
    readonly mountId: MountId
    readonly parentRoot: VfsRootedFilesystem
    readonly leaf: Uint8Array
    readonly trailingSlash: boolean
  }>
}

/**
 * Reconstruct the canonical absolute byte path for `(mount, dirIno)` across mount boundaries.
 * Throws `ENOENT` if the directory or an ancestor is unlinked/detached, or `ENAMETOOLONG` if
 * the directory hierarchy exceeds the maximum depth cap — never returns a partial path.
 */
export async function reconstructCanonicalDirPath(
  mount: WalkableMountNode,
  dirIno: InodeId,
  caller: CallerContext,
): Promise<Uint8Array> {
  const reversed: Uint8Array[] = []
  let curMount: WalkableMountNode = mount
  let curIno = dirIno
  for (let depth = 0; depth < 1024; depth++) {
    if (curMount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory mount is detached")
    }
    if (curIno === curMount.rootInode) {
      if (!curMount.parentMount || curMount.coveredInode === undefined) {
        reversed.reverse()
        return joinPathComponents(reversed, true)
      }
      curIno = curMount.coveredInode
      curMount = curMount.parentMount
      continue
    }
    const link = await curMount.driver.getDirectoryParent(curIno, caller)
    if (!link) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is unlinked or unreachable")
    }
    reversed.push(link.name)
    curIno = link.parent
  }
  throw new VfsErrnoError(Errno.ENAMETOOLONG, "Directory path exceeds maximum depth")
}

/** Capture ancestor entry anchors from `targetInode` up to `mount.rootInode` for entry-bound roots. */
async function captureMountAncestorAnchors(
  mount: WalkableMountNode,
  targetInode: InodeId,
  caller: CallerContext,
): Promise<readonly EntryAnchor[]> {
  const anchors: EntryAnchor[] = []
  const visited = new Set<InodeId>()
  let cur = targetInode
  while (!visited.has(cur) && cur !== mount.rootInode) {
    visited.add(cur)
    const parentLink = await mount.driver.getDirectoryParent(cur, caller)
    if (!parentLink) break
    const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name)
    if (!found || found.inode.ino !== cur) {
      throw new VfsErrnoError(Errno.ESTALE, "Root directory moved during binding")
    }
    anchors.push({
      parent: parentLink.parent,
      name: parentLink.name,
      expectedEntryVersion: found.entryVersion,
      expectedInode: cur,
    })
    cur = parentLink.parent
  }
  return anchors
}

/** Step `..` upward across mount boundaries while respecting root/mount confinement. */
export async function stepMountDotDot<M extends WalkableMountNode>(
  mount: M,
  inode: InodeId,
  rootMount: M,
  rootDir: InodeId,
  caller: CallerContext,
  confineToMount: boolean,
  rejectDotDotEscape = false,
): Promise<{ readonly mount: M; readonly inode: InodeId }> {
  let curMount: M = mount
  let curInode = inode
  while (curInode === curMount.rootInode) {
    if (curMount === rootMount && curInode === rootDir) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
      }
      return { mount: curMount, inode: curInode }
    }
    if (!curMount.parentMount || curMount.coveredInode === undefined || confineToMount) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
      }
      return { mount: curMount, inode: curInode }
    }
    curInode = curMount.coveredInode
    curMount = curMount.parentMount as M
  }
  if (curMount === rootMount && curInode === rootDir) {
    if (rejectDotDotEscape) {
      throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
    }
    return { mount: curMount, inode: curInode }
  }
  const parentLink = await curMount.driver.getDirectoryParent(curInode, caller)
  if (parentLink) return { mount: curMount, inode: parentLink.parent }
  // A removed directory still climbs to the parent it had (docs/host-abi.md, as on Linux).
  const former = curMount.driver.getRemovedDirectoryParent?.(curInode)
  return { mount: curMount, inode: former ?? curInode }
}

/** Socket inode identity disambiguated by mount key. */
export interface SocketNodeIdentity {
  readonly fsId: string
  readonly mountId: MountId
  readonly mountKey: number
  readonly ino: InodeId
}

/** Validate a resolved existing target as a socket inode and verify requested access. */
export function validateResolvedSocketTarget(
  target: ExistingTarget,
  caller: CallerContext,
  accessMask: number,
): SocketNodeIdentity {
  if (target.inode.kind !== NodeKinds.SOCKET) {
    throw new VfsErrnoError(Errno.ECONNREFUSED, "Target path is not a Unix domain socket")
  }
  checkInodeAccess(caller, target.inode, accessMask, target.mount.flags)
  return {
    fsId: target.mount.driverRef.fsId,
    mountId: target.mount.id,
    mountKey: target.mount.mountKey,
    ino: target.inode.ino,
  }
}

/** The special inodes a path call creates: an AF_UNIX `bind()` name or a `mkfifo` FIFO. */
export type SpecialNodeKind = typeof NodeKinds.SOCKET | typeof NodeKinds.FIFO

/**
 * Create a special inode inside a resolved parent directory, reporting errors in Linux's order
 * (`filename_create`, then `may_create`): no search permission on the parent, an existing entry,
 * a trailing slash on the missing leaf, a read-only mount, then no write permission. A socket
 * reports an existing entry as `EADDRINUSE`, as `bind()` does.
 */
export async function createSpecialInodeInParent(
  kind: SpecialNodeKind,
  mount: {
    readonly id: MountId
    readonly mountKey: number
    readonly driver: FilesystemDriver
    readonly driverRef: { readonly fsId: string }
    readonly flags: MountFlags
  },
  parent: InodeRecord,
  leaf: Uint8Array,
  trailingSlash: boolean,
  caller: CallerContext,
  emitMutation: (event: MutationWatchEvent) => Promise<void>,
  requestedMode: number,
): Promise<SocketNodeIdentity> {
  checkInodeAccess(caller, parent, ACCESS_EXEC, mount.flags)
  if (await mount.driver.lookup(caller, parent.ino, leaf)) throw existingEntry(kind)
  if (trailingSlash) throw new VfsErrnoError(Errno.ENOENT, "Trailing '/' names a directory")
  if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags)
  const attrs = computeCreationAttributes(caller, parent, requestedMode, kind)
  try {
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.CREATE,
      parent: parent.ino,
      name: leaf,
      nodeKind: kind,
      mode: attrs.mode,
      uid: attrs.uid,
      gid: attrs.gid,
      exclusive: true,
      expectParentRevision: parent.dirRevision,
    })
    const inode = applied.inode!
    await emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.CREATE,
      entryKind: kind,
      file: inode.fileIdentity,
      inode: inode.ino,
      parentInode: parent.ino,
      name: leaf,
    })
    return {
      fsId: mount.driverRef.fsId,
      mountId: mount.id,
      mountKey: mount.mountKey,
      ino: inode.ino,
    }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) throw existingEntry(kind)
    throw err
  }
}

function existingEntry(kind: SpecialNodeKind): VfsErrnoError {
  return kind === NodeKinds.SOCKET
    ? new VfsErrnoError(Errno.EADDRINUSE, "Socket path already exists")
    : new VfsErrnoError(Errno.EEXIST, "Path already exists")
}

/**
 * The shared state of a new description `id` of `inode` on `mount`. `description` is the access
 * `openDescription` admitted, undefined for a driver without the hook.
 */
export function buildSharedOfdState(
  id: bigint,
  mount: MountNode,
  inode: InodeRecord,
  options: OpenOptions,
  description: DescriptionAccess | undefined,
): SharedOfdState {
  return {
    id,
    mount: {
      id: mount.id,
      fsId: mount.driverRef.fsId,
      driver: mount.driver,
      flags: mount.flags,
    },
    inode: inode.ino,
    access: options.access,
    description,
    directory: inode.kind === NodeKinds.DIRECTORY,
    fifo: inode.kind === NodeKinds.FIFO,
    append: Boolean(options.append),
    syncOnWrite: Boolean(options.sync),
    offset: 0n,
    refs: 1,
    inFlightOps: 0,
    closingFinal: false,
    finalReleaseDone: false,
    cursorChain: Promise.resolve(),
    rendered: undefined,
  }
}

/** Create a new regular file inside a resolved missing parent directory for `O_CREAT`. */
async function createFileInMissingParent(params: {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly flags: MountFlags
  readonly parent: InodeRecord
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
  readonly linkChainTag: string
  readonly options: OpenOptions
  readonly caller: CallerContext
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  if (params.trailingSlash) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot create file with trailing slash")
  }
  if (params.options.directory || params.options.access === OpenAccess.SEARCH) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Cannot create regular file with O_DIRECTORY")
  }
  checkInodeAccess(params.caller, params.parent, ACCESS_WRITE | ACCESS_EXEC, params.flags)
  const attrs = computeCreationAttributes(
    params.caller,
    params.parent,
    params.options.mode ?? 0o666,
    "file",
  )
  const applied = await params.driver.apply(params.caller, {
    kind: MutationKind.CREATE,
    parent: params.parent.ino,
    name: params.leaf,
    nodeKind: NodeKinds.FILE,
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  })
  const created = applied.inode!
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: WatchChangeKind.CREATE,
    entryKind: created.kind,
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.leaf,
  })
  const entryVersion = `${applied.entryVersion!}${compactLinkChainTag(params.linkChainTag)}`
  return { inode: created, entryVersion }
}
/**
 * Refuse a new directory `name` under `parent` the way the create would. The mount dry run and
 * `mkdir -p` share it so the dry run never passes a parent the create then refuses. A removed
 * directory (still reachable through a bind mount or an open handle) takes no new entries: ENOENT,
 * checked before access as Linux `may_create` does.
 */
export function assertDirectoryCreatable(
  caller: CallerContext,
  parent: InodeRecord,
  name: Uint8Array,
  flags: MountFlags,
): void {
  validateEntryName(name)
  if (parent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Parent directory was removed")
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, flags)
  assertUnsealedDirectory(parent)
}

/** Create an intermediate directory during recursive `mkdir -p` walk. */
export async function createIntermediateDirectory(params: {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly flags: MountFlags
  readonly parent: InodeRecord
  readonly name: Uint8Array
  readonly mode: number
  readonly caller: CallerContext
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  assertDirectoryCreatable(params.caller, params.parent, params.name, params.flags)
  const attrs = computeCreationAttributes(params.caller, params.parent, params.mode, "directory")
  const applied = await params.driver.apply(params.caller, {
    kind: MutationKind.CREATE,
    parent: params.parent.ino,
    name: params.name,
    nodeKind: NodeKinds.DIRECTORY,
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  })
  const created = applied.inode!
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: WatchChangeKind.CREATE,
    entryKind: "directory",
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.name,
  })
  return { inode: created, entryVersion: applied.entryVersion! }
}

/**
 * Following a magic symlink (`/proc/<pid>/exe`, `/proc/<pid>/fd/<n>`) needs a live kernel resource
 * behind it. None is retained, so rooted walks get EACCES and every other walk ENOENT.
 */
export function rejectMagicSymlink(
  policy: Pick<ResolvePolicy, "allowMagicLinks" | "absoluteSymlinks">,
): never {
  if (policy.absoluteSymlinks === "reject-all") {
    throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy")
  }
  if (!policy.allowMagicLinks) {
    throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden in rooted walks")
  }
  throw new VfsErrnoError(Errno.ENOENT, "Magic link has no live kernel resource")
}

/** Revalidate all active entry-bound rooted handles for `driver`, expiring any whose anchor chain broke. */
export async function revalidateEntryRootsForDriver(
  entryBoundRoots: Set<RootedRegistration>,
  mounts: ReadonlyMap<MountId, { readonly driver: FilesystemDriver; readonly detached: boolean }>,
  watches: VfsWatchManager,
  driver: FilesystemDriver,
): Promise<void> {
  if (entryBoundRoots.size === 0) return
  for (const reg of Array.from(entryBoundRoots)) {
    if (reg.isClosed()) {
      entryBoundRoots.delete(reg)
      continue
    }
    const mount = mounts.get(reg.mountId)
    if (!mount || mount.detached) {
      reg.markExpired()
      watches.expireOwner(reg.ownerToken, "replaced")
      entryBoundRoots.delete(reg)
      continue
    }
    if (mount.driver !== driver || !reg.anchors) continue
    try {
      await verifyAnchorChain(mount.driver, reg.anchors, reg.caller)
    } catch {
      reg.markExpired()
      watches.expireOwner(reg.ownerToken, "replaced")
      entryBoundRoots.delete(reg)
    }
  }
}

/** Apply a regular symlink target onto `queue` and return the next directory anchor. */
export function applySymlinkTarget<M extends WalkableMountNode>(
  targetBytes: Uint8Array,
  curMount: M,
  curDir: InodeId,
  rootMount: M,
  rootDir: InodeId,
  absoluteSymlinks: RootSymlinkPolicy | "reject-eperm",
  queue: Uint8Array[],
): { readonly nextMount: M; readonly nextInode: InodeId; readonly trailingSlash: boolean } {
  if (absoluteSymlinks === "reject-all") {
    throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy")
  }
  const linkParsed = parseBytePath(targetBytes)
  let nextMount = curMount
  let nextInode = curDir
  if (linkParsed.absolute) {
    if (absoluteSymlinks === "reject-eperm") {
      throw new VfsErrnoError(Errno.EPERM, "Absolute symlinks are rejected by directory policy")
    }
    if (absoluteSymlinks === "reject") {
      throw new VfsErrnoError(Errno.EACCES, "Absolute symlinks are rejected by root policy")
    }
    nextMount = rootMount
    nextInode = rootDir
  }
  for (let i = linkParsed.components.length - 1; i >= 0; i--) {
    queue.unshift(linkParsed.components[i]!)
  }
  return { nextMount, nextInode, trailingSlash: linkParsed.trailingSlash }
}
/** Traverse stacked child mounts attached to `inode`, enforcing confinement and loop bounds. */
export async function traverseMountedChildren<
  M extends WalkableMountNode & {
    readonly id: MountId
    readonly children: ReadonlyMap<InodeId, M>
  },
>(
  mount: M,
  inode: InodeRecord,
  entryVersion: string,
  caller: CallerContext,
  confineToMount: boolean,
  onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void,
): Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly entryVersion: string }> {
  let curMount = mount
  let curInode = inode
  let curVersion = entryVersion
  let hops = 0
  while (curMount.children.has(curInode.ino)) {
    if (confineToMount) {
      throw new VfsErrnoError(Errno.EXDEV, "Rooted filesystem cannot cross mount boundary")
    }
    hops++
    if (hops > SYMLOOP_MAX) throw new VfsErrnoError(Errno.ELOOP, "Mount stack loop")
    curMount = curMount.children.get(curInode.ino)!
    onMountVisit?.(curMount.driver.kind)
    curInode = await curMount.driver.getattr(caller, curMount.rootInode)
    curVersion = `mount:${curMount.id}:${curMount.rootInode.toString(16)}`
  }
  return { mount: curMount, inode: curInode, entryVersion: curVersion }
}

/** Compute a stable directory entry version tag for `(mount, inode)`. */
export async function computeEntryVersionForDir<
  M extends WalkableMountNode & { readonly id: MountId },
>(mount: M, inode: InodeId, caller: CallerContext): Promise<string> {
  if (inode === mount.rootInode) return `mount:${mount.id}:${inode.toString(16)}`
  const parentLink = await mount.driver.getDirectoryParent(inode, caller)
  if (!parentLink) return `dir:${mount.id}:${inode.toString(16)}`
  const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name)
  if (found && found.inode.ino === inode) return found.entryVersion
  return `dir:${mount.id}:${inode.toString(16)}`
}

/** Resolve `(parent directory, leaf name)` for creation/mutation operations. */
export async function resolveParentAndLeafTarget<
  M extends WalkableMountNode & { readonly flags: MountFlags },
>(params: {
  readonly rawPath: Uint8Array
  readonly rootMount: M
  readonly rootDir: InodeId
  readonly startMount: M
  readonly startDir: InodeId
  readonly caller: CallerContext
  readonly resolveExistingParent: (
    parentBytes: Uint8Array,
  ) => Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly linkChainTag: string }>
}): Promise<{
  readonly mount: M
  readonly parent: InodeRecord
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
  readonly linkChainTag: string
}> {
  const parsed = parseBytePath(params.rawPath)
  if (parsed.components.length === 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Operation requires a non-root entry path")
  }
  const leaf = parsed.components[parsed.components.length - 1]!
  validateEntryName(leaf)
  const parentComps = parsed.components.slice(0, -1)
  let mount: M
  let parent: InodeRecord
  let linkChainTag = ""
  if (parentComps.length === 0) {
    mount = parsed.absolute ? params.rootMount : params.startMount
    const dirIno = parsed.absolute ? params.rootDir : params.startDir
    parent = await mount.driver.getattr(params.caller, dirIno)
  } else {
    const parentBytes = joinPathComponents(parentComps, parsed.absolute)
    const parentTarget = await params.resolveExistingParent(parentBytes)
    mount = parentTarget.mount
    parent = parentTarget.inode
    linkChainTag = parentTarget.linkChainTag
  }
  if (parent.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Parent path is not a directory")
  }
  checkInodeAccess(params.caller, parent, ACCESS_EXEC, mount.flags)
  return {
    mount,
    parent,
    leaf,
    trailingSlash: parsed.trailingSlash,
    linkChainTag,
  }
}

function accessMaskFor(access: OpenOptions["access"]): number {
  if (access === OpenAccess.SEARCH) return ACCESS_EXEC
  if (access === OpenAccess.READ) return ACCESS_READ
  if (access === OpenAccess.WRITE) return ACCESS_WRITE
  return ACCESS_READ | ACCESS_WRITE
}

/** The open-time access of a new description, as `FilesystemDriver.openDescription` receives it. */
function descriptionAccessOf(options: OpenOptions): DescriptionAccess {
  return {
    read: options.access === OpenAccess.READ || options.access === OpenAccess.READWRITE,
    write: options.access === OpenAccess.WRITE || options.access === OpenAccess.READWRITE,
    append: options.append === true,
  }
}

/** A pending `openDescription` call and the access it was given. */
export interface DescriptionAdmission {
  readonly access: DescriptionAccess
  readonly admitted: Promise<void>
}

/**
 * Tell the driver about a new description before it exists. Undefined for a driver without the
 * hook, so its opens take no extra await and allocate nothing.
 */
export function admitDriverDescription(
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  options: OpenOptions,
): DescriptionAdmission | undefined {
  if (!driver.openDescription) return undefined
  const access = descriptionAccessOf(options)
  return {
    access,
    admitted: callOpenDescription(driver.openDescription, driver, caller, inode, access),
  }
}

/** Call `hook`, turning a synchronous throw into a rejection so every caller cleans up one way. */
function callOpenDescription(
  hook: NonNullable<FilesystemDriver["openDescription"]>,
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  access: DescriptionAccess,
): Promise<void> {
  try {
    return hook.call(driver, caller, inode, access)
  } catch (err) {
    return Promise.reject(err)
  }
}

/** What a kernel open asks of the file it reaches, for the shared open rules. */
export function openIntentOf(
  options: OpenOptions,
): Pick<OpenIntent, "create" | "truncate" | "write"> {
  return {
    create: options.create === true,
    truncate: options.truncate === true,
    write: options.access === OpenAccess.WRITE || options.access === OpenAccess.READWRITE,
  }
}

/** Retain the inode when reopening an existing open file. */
export async function retainReopenResources(
  mount: MountNode,
  inode: InodeRecord,
  releaseMount: () => Promise<void>,
): Promise<void> {
  try {
    mount.driver.retainOpen(inode.ino, inode)
  } catch (err) {
    await releaseMount()
    throw err
  }
}

/** Validate target inode kind, executable lease write protection, and access bits for `openInner`. */
export function validateOpenTarget(params: {
  readonly inode: InodeRecord
  readonly mountFlags: MountFlags
  readonly createdNow: boolean
  readonly options: OpenOptions
  readonly caller: CallerContext
}): void {
  if (params.inode.kind === NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.ELOOP, "Cannot open symlink directly with noFollow")
  }
  if (
    (params.options.directory || params.options.access === OpenAccess.SEARCH) &&
    params.inode.kind !== NodeKinds.DIRECTORY
  ) {
    throw new VfsErrnoError(Errno.ENOTDIR, "O_DIRECTORY requires a directory target")
  }
  if (
    params.inode.kind === NodeKinds.DIRECTORY &&
    refusesDirectoryOpen(openIntentOf(params.options))
  ) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot open directory with write, truncate, or create")
  }
  if (params.createdNow) return
  // As Linux's sb_permission: a read-only mount refuses writes to files, directories and links,
  // never to a device or a FIFO.
  const effectiveFlags =
    params.inode.kind === NodeKinds.DEVICE || params.inode.kind === NodeKinds.FIFO
      ? { ...params.mountFlags, readOnly: false }
      : params.mountFlags
  // As Linux's build_open_flags, O_TRUNC asks for write permission whatever the access mode.
  const truncateMask = params.options.truncate ? ACCESS_WRITE : 0
  checkInodeAccess(
    params.caller,
    params.inode,
    accessMaskFor(params.options.access) | truncateMask,
    effectiveFlags,
  )
  if (params.inode.kind === NodeKinds.DEVICE && isTtyDeviceId(params.inode.deviceId)) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Character device requires TTY transport")
  }
  // Only the kernel's FIFO open passes the intent: every other route fails closed here, before
  // any description, reservation or rendezvous is made, instead of opening the FIFO as data.
  if (params.inode.kind === NodeKinds.FIFO && !params.options.fifo) {
    throw new VfsErrnoError(Errno.ENOTSUP, "This open path cannot open a FIFO")
  }
}

function isTtyDeviceId(deviceId: string | undefined): boolean {
  return (
    deviceId === TtyDeviceKind.PTMX ||
    deviceId === TtyDeviceKind.TTY ||
    (deviceId?.startsWith("pts:") ?? false)
  )
}

/** Atomically retain an open directory pin for `openRoot`, verify liveness, and capture entry anchors. */
export async function retainAndVerifyRootDirectory<
  M extends WalkableMountNode & { readonly id: MountId },
>(params: {
  readonly mount: M
  readonly inode: InodeRecord
  readonly binding: "entry" | "inode"
  readonly caller: CallerContext
  readonly retainMountRef: (id: MountId) => void
  readonly releaseMountRef: (id: MountId) => Promise<void>
}): Promise<readonly EntryAnchor[] | undefined> {
  params.retainMountRef(params.mount.id)
  let inodeRetained = false
  try {
    const retained = params.mount.driver.tryRetainOpen
      ? params.mount.driver.tryRetainOpen(params.inode.ino)
      : (params.mount.driver.retainOpen(params.inode.ino, params.inode), true)
    if (!retained) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is being reclaimed")
    }
    inodeRetained = true
    const live = await params.mount.driver.getattr(params.caller, params.inode.ino)
    if (live.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory")
    }
    if (params.binding !== RootBinding.ENTRY) return undefined
    return await captureMountAncestorAnchors(params.mount, params.inode.ino, params.caller)
  } catch (err) {
    if (inodeRetained) params.mount.driver.releaseOpen(params.inode.ino)
    await params.releaseMountRef(params.mount.id)
    throw err
  }
}

export function incrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  map.set(ino, (map.get(ino) ?? 0) + 1)
}

export function decrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  const next = (map.get(ino) ?? 1) - 1
  if (next <= 0) map.delete(ino)
  else map.set(ino, next)
}

interface ParentLeafTarget {
  readonly parentRoot: {
    stat(
      path: Uint8Array,
      options?: { readonly follow?: boolean },
    ): Promise<{ readonly kind: string }>
  }
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
}

export async function resolveOrCreateOpenTarget(params: {
  readonly rawPath: Uint8Array
  readonly options: OpenOptions
  readonly policy: ResolvePolicy
  readonly assertLive?: () => Promise<void>
  readonly resolveUnified: (
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ) => Promise<UnifiedResolveResult>
  readonly emitMutation: (ev: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly target: ExistingTarget; readonly createdNow: boolean }> {
  const { rawPath, options, policy, assertLive, resolveUnified, emitMutation } = params
  const followFinal = !options.noFollow && !options.exclusive
  for (let attempt = 0; attempt < 2; attempt++) {
    if (assertLive) await assertLive()
    const resolved = await resolveUnified(rawPath, {
      ...policy,
      followFinal,
      allowMissingLeaf: true,
    })
    if (resolved.kind === "existing") {
      if (!options.exclusive) return { target: resolved, createdNow: false }
      throw new VfsErrnoError(Errno.EEXIST, "File already exists")
    }
    try {
      const created = await createFileInMissingParent({
        mountId: resolved.mount.id,
        driver: resolved.mount.driver,
        flags: resolved.mount.flags,
        parent: resolved.parent,
        leaf: resolved.leaf,
        trailingSlash: resolved.trailingSlash,
        linkChainTag: resolved.linkChainTag,
        options,
        caller: policy.caller,
        emitMutation,
      })
      return {
        target: {
          kind: "existing",
          mount: resolved.mount,
          inode: created.inode,
          entryVersion: created.entryVersion,
          linkChainTag: resolved.linkChainTag,
          trailingSlash: false,
        },
        createdNow: true,
      }
    } catch (err) {
      if (
        !options.exclusive &&
        isVfsErrnoError(err) &&
        (err.errno === Errno.EEXIST || err.errno === Errno.ESTALE) &&
        attempt === 0
      ) {
        continue
      }
      throw err
    }
  }
  throw new VfsErrnoError(Errno.EEXIST, "Concurrent create contention")
}

export function walkVirtualDirectory(component: Uint8Array, depth: number): number {
  if (isDot(component)) return depth
  if (isDotDot(component)) return depth - 1
  validateEntryName(component)
  return depth + 1
}

/**
 * A symlink or hard link's new name ending in '/', as Linux's `filename_create` answers it: an
 * existing entry, followed or not, is EEXIST and a missing one ENOENT.
 */
export async function refuseSlashedNewName(parent: ParentLeafTarget): Promise<never> {
  await parent.parentRoot.stat(parent.leaf, { follow: false })
  throw new VfsErrnoError(Errno.EEXIST, "File exists")
}

/** Enforce POSIX trailing-slash directory requirements on rename operands before mutation. */
export async function validateRenameTrailingSlash(
  from: ParentLeafTarget,
  to: ParentLeafTarget,
): Promise<void> {
  if (!from.trailingSlash && !to.trailingSlash) return
  const fromStat = await from.parentRoot.stat(from.leaf, { follow: false })
  if (fromStat.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
  }
  if (!to.trailingSlash) return
  try {
    const toStat = await to.parentRoot.stat(to.leaf, { follow: false })
    if (toStat.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
    }
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return
    throw err
  }
}

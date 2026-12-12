import { clampDirPageLimit, joinPathComponents } from "./bytes.js"
import type { VfsEngine } from "./engine.js"
import {
  admitDriverDescription,
  reconstructCanonicalDirPath,
  retainReopenResources,
  validateOpenTarget,
  type MountNode,
  type RetainedDirRef,
  type WasiEngineHost,
} from "./engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { namesSyntheticFile } from "./synthetic-file-path.js"
import { toPathStat, type VfsOpenFile } from "./ofd.js"
import {
  ACCESS_READ,
  assertOwnerOrRoot,
  assertWritableMount,
  checkInodeAccess,
  normalizeChmodMode,
} from "./permissions.js"
import { ProbeStatus } from "./transport/lane-layout.js"
import {
  WatchChangeKind,
  MutationKind,
  ROOT_CALLER,
  SYMLOOP_MAX,
  type CallerContext,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeRecord,
  type OpenOptions,
  type PathStat,
  DriverKind,
} from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"

const DOT_BYTES = new Uint8Array([0x2e])

/**
 * Reopen `source`'s live inode as a fresh independent OFD (offset 0, independent flags).
 * `admit` runs once the inode and mount allow the open, as Linux's `may_open` decides, and before
 * any description exists or truncation happens; it may refuse the reopen on other grounds.
 */
export async function reopenOpenFile(
  engine: VfsEngine,
  source: VfsOpenFile,
  options: OpenOptions,
  caller: CallerContext = ROOT_CALLER,
  admit?: () => void,
): Promise<VfsOpenFile> {
  if (options.create || options.exclusive) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot create or exclusive-open an existing fd")
  }
  const host = engine.wasiOpsHost()
  const mount = host.getMount(source.mountId)
  if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Mount is no longer active")
  const inode = await mount.driver.getattr(caller, source.inode)
  validateOpenTarget({ inode, mountFlags: mount.flags, createdNow: false, options, caller })
  admit?.()
  host.retainMountRef(mount.id)
  await retainReopenResources(mount, inode, () => host.releaseMountRef(mount.id))
  const admission = admitDriverDescription(mount.driver, caller, inode.ino, options)
  if (admission) await awaitReopenAdmission(admission.admitted, host, mount, inode)
  const file = host.createOfd(mount, inode, options, caller, admission?.access)
  if (!options.truncate || inode.kind !== NodeKinds.FILE) return file
  return host.truncateOpened(file, { mount, inode, caller })
}

/** Wait for a reopen's `openDescription`; a refusal drops the reopen's references. */
async function awaitReopenAdmission(
  admitted: Promise<void>,
  host: WasiEngineHost,
  mount: MountNode,
  inode: InodeRecord,
): Promise<void> {
  try {
    await admitted
  } catch (err) {
    mount.driver.releaseOpen(inode.ino)
    await host.releaseMountRef(mount.id)
    throw err
  }
}

/**
 * `truncate(2)` of a name that reaches `source`'s inode, such as `/proc/self/fd/N`. As Linux's
 * `vfs_truncate`, a directory is EISDIR and any other non-regular file EINVAL; then the inode's
 * write permission decides, not `source`'s access mode. The inode is reopened inside the engine
 * only, so no process descriptor is taken or closed and the caller's record locks stay.
 */
export async function truncateOpenFile(
  engine: VfsEngine,
  source: VfsOpenFile,
  size: bigint,
  growOnly: boolean,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  const mount = requireMount(engine.wasiOpsHost(), source.mountId)
  const inode = await mount.driver.getattr(caller, source.inode)
  if (inode.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot truncate a directory")
  }
  if (inode.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated")
  }
  const file = await reopenOpenFile(engine, source, { access: OpenAccess.WRITE }, caller)
  try {
    await file.truncate(size, growOnly ? { growOnly: true } : undefined)
  } finally {
    await file.close({ skipPosixRelease: true })
  }
}

export type StatAtResult =
  | { readonly kind: "stat"; readonly stat: PathStat; readonly cacheable: boolean }
  | { readonly kind: "enoent"; readonly parentExists: boolean; readonly cacheable: boolean }

/** Resolve and stat relative to an optional directory ref, reporting parent existence on ENOENT. */
export async function statAtWithCacheability(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: {
    readonly follow?: boolean
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<StatAtResult> {
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  let cacheable = true
  const onMountVisit = (kind: FilesystemDriver["kind"]): void => {
    if (kind !== DriverKind.TMPFS && kind !== DriverKind.DISKFS) cacheable = false
  }
  const policy = {
    ...host.policyFor(caller, options.follow ?? true, options.cwd, options.rooted ?? true),
    allowMissingLeaf: true,
    onMountVisit,
  }
  try {
    const target = await host.resolve(rawPath, policy)
    if (target.kind === "missing") {
      return { kind: "enoent", parentExists: true, cacheable }
    }
    return { kind: "stat", stat: toPathStat(target.inode, target.entryVersion), cacheable }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
      return { kind: "enoent", parentExists: false, cacheable }
    }
    throw err
  }
}

export interface AccessAtResult {
  readonly isDirectory: boolean
}

/** Check effective access permissions relative to an optional directory ref. */
export async function accessAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  amode: number,
  options: {
    readonly follow?: boolean
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<AccessAtResult> {
  if (!Number.isInteger(amode) || (amode & ~7) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access mode")
  }
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  const policy = host.policyFor(caller, options.follow ?? true, options.cwd, options.rooted ?? true)
  const target = await host.resolve(rawPath, { ...policy, allowMissingLeaf: false })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (amode !== 0) {
    const effectiveFlags =
      target.inode.kind === NodeKinds.DEVICE
        ? { ...target.mount.flags, readOnly: false }
        : target.mount.flags
    checkInodeAccess(caller, target.inode, amode, effectiveFlags)
  }
  return { isDirectory: target.inode.kind === NodeKinds.DIRECTORY }
}

export interface ProbeAtResult {
  readonly index: number
  readonly statuses: Uint8Array
  readonly cacheable: boolean
}

/** Batched path probe evaluating up to 64 candidate paths in one owner turn. */
export async function probeAt(
  engine: VfsEngine,
  paths: readonly Uint8Array[],
  wanted: "file" | "directory",
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
    /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
    readonly hasMachineId?: boolean
  } = {},
): Promise<ProbeAtResult> {
  const statuses = new Uint8Array(paths.length)
  let allCacheable = true
  let matched = -1
  for (let i = 0; i < paths.length; i++) {
    let res = await probeSinglePath(engine, paths[i]!, options)
    // A missing path naming a served synthetic `/etc` file is a file whatever kind is wanted:
    // the client caches each status by path for both kinds of query.
    if (res.status === ProbeStatus.ENOENT)
      res = await probeSynthetic(engine, paths[i]!, res, options)
    if (!res.cacheable) allCacheable = false
    statuses[i] = res.status
    const isHit =
      (wanted === NodeKinds.FILE && res.status === ProbeStatus.FILE) ||
      (wanted === NodeKinds.DIRECTORY && res.status === ProbeStatus.DIRECTORY)
    if (isHit) {
      matched = i
      return { index: matched, statuses: statuses.subarray(0, i + 1), cacheable: allCacheable }
    }
  }
  return { index: matched, statuses, cacheable: allCacheable }
}

async function probeSynthetic(
  engine: VfsEngine,
  path: Uint8Array,
  missing: { readonly status: number; readonly cacheable: boolean },
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
    readonly hasMachineId?: boolean
  },
): Promise<{ readonly status: number; readonly cacheable: boolean }> {
  const scope = {
    caller: options.caller ?? ROOT_CALLER,
    rooted: options.rooted ?? true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }
  if (!(await namesSyntheticFile(engine, path, scope, options.hasMachineId === true)))
    return missing
  return { status: ProbeStatus.FILE, cacheable: missing.cacheable }
}

async function probeSinglePath(
  engine: VfsEngine,
  path: Uint8Array,
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  },
): Promise<{ readonly status: number; readonly cacheable: boolean }> {
  if (path.byteLength === 0 || (options.cwd !== undefined && path[0] === 0x2f)) {
    return { status: ProbeStatus.ERROR, cacheable: true }
  }
  try {
    const res = await statAtWithCacheability(engine, path, { ...options, follow: true })
    if (res.kind === "enoent") {
      return { status: ProbeStatus.ENOENT, cacheable: res.cacheable }
    }
    if (res.stat.kind === NodeKinds.FILE)
      return { status: ProbeStatus.FILE, cacheable: res.cacheable }
    if (res.stat.kind === NodeKinds.DIRECTORY) {
      return { status: ProbeStatus.DIRECTORY, cacheable: res.cacheable }
    }
    return { status: ProbeStatus.OTHER, cacheable: res.cacheable }
  } catch {
    return { status: ProbeStatus.ERROR, cacheable: false }
  }
}

/** Open a file or directory relative to an optional directory ref with rooted/confined semantics. */
export async function openAtDir(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: OpenOptions,
  context: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<VfsOpenFile> {
  const host = engine.wasiOpsHost()
  const caller = context.caller ?? ROOT_CALLER
  const policy = host.policyFor(caller, !options.noFollow, context.cwd, context.rooted ?? true)
  return host.openUnder(rawPath, options, policy)
}

/** Read a symlink target relative to an optional directory ref with rooted/confined semantics. */
export async function readlinkAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  context: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<Uint8Array> {
  const host = engine.wasiOpsHost()
  const caller = context.caller ?? ROOT_CALLER
  const policy = host.policyFor(caller, false, context.cwd, context.rooted ?? true)
  const target = await host.resolve(rawPath, { ...policy, allowMissingLeaf: false })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  return (await target.mount.driver.readlink(caller, target.inode.ino)).target
}

/** Change mode bits on an open VFS file descriptor (works even after unlink). */
export async function fchmodOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  assertWritableMount(mount.flags)
  await host.runMutation(async () => {
    const rec = await mount.driver.getattr(caller, file.inode)
    assertOwnerOrRoot(caller, rec)
    const normalized = normalizeChmodMode(caller, rec, mode)
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.CHMOD,
      inode: file.inode,
      mode: normalized,
    })
    await host.emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: rec.kind,
      file: rec.fileIdentity,
      inode: file.inode,
    })
  })
}

/** Update atime/mtime on an open VFS file descriptor (works even after unlink). */
export async function fsetTimesOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  assertWritableMount(mount.flags)
  await host.runMutation(async () => {
    const rec = await mount.driver.getattr(caller, file.inode)
    assertOwnerOrRoot(caller, rec)
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.SET_TIMES,
      inode: file.inode,
      ...(times.atimeNs !== undefined ? { atimeNs: times.atimeNs } : {}),
      ...(times.mtimeNs !== undefined ? { mtimeNs: times.mtimeNs } : {}),
    })
    await host.emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: rec.kind,
      file: rec.fileIdentity,
      inode: file.inode,
    })
  })
}

async function mutateDirAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
  apply: (target: {
    readonly mount: MountNode
    readonly inode: InodeRecord
  }) => Promise<{ readonly mutationSeq: bigint }>,
): Promise<void> {
  const host = engine.wasiOpsHost()
  await host.runMutation(async () => {
    const target = await host.resolve(rawPath, host.policyFor(caller, true, cwd, rooted))
    if (target.kind !== "existing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
    assertWritableMount(target.mount.flags)
    assertOwnerOrRoot(caller, target.inode)
    const applied = await apply(target)
    await host.emitMutation({
      mountId: target.mount.id,
      driver: target.mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: target.inode.kind,
      file: target.inode.fileIdentity,
      inode: target.inode.ino,
    })
  })
}

/** Update mode on a directory resolved directly (`.` / `./` / `..` / `/`) without parent/leaf split. */
export function chmodDirAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
  cwd?: RetainedDirRef,
  rooted = false,
): Promise<void> {
  return mutateDirAt(engine, rawPath, caller, cwd, rooted, (target) =>
    target.mount.driver.apply(caller, {
      kind: MutationKind.CHMOD,
      inode: target.inode.ino,
      mode: normalizeChmodMode(caller, target.inode, mode),
    }),
  )
}

/** Update timestamps on a directory resolved directly (`.` / `./` / `..` / `/`) without parent/leaf split. */
export function setTimesDirAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
  caller: CallerContext = ROOT_CALLER,
  cwd?: RetainedDirRef,
  rooted = false,
): Promise<void> {
  return mutateDirAt(engine, rawPath, caller, cwd, rooted, (target) =>
    target.mount.driver.apply(caller, {
      kind: MutationKind.SET_TIMES,
      inode: target.inode.ino,
      ...(times.atimeNs !== undefined ? { atimeNs: times.atimeNs } : {}),
      ...(times.mtimeNs !== undefined ? { mtimeNs: times.mtimeNs } : {}),
    }),
  )
}

/** Enumerate directory entries directly from an open VFS directory descriptor. */
export async function readdirOpenDir(
  engine: VfsEngine,
  file: VfsOpenFile,
  options: { readonly afterName?: Uint8Array; readonly pageEntries?: number } = {},
  caller: CallerContext = ROOT_CALLER,
): Promise<DirectoryPage> {
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  const rec = await mount.driver.getattr(caller, file.inode)
  if (rec.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory")
  }
  checkInodeAccess(caller, rec, ACCESS_READ, mount.flags)
  const limit = clampDirPageLimit(options.pageEntries ?? 256)
  const page = await mount.driver.readDirectory(
    caller,
    file.inode,
    options.afterName ? { afterName: options.afterName } : {},
    limit,
  )
  if (page.nextCursor?.handleId !== undefined) {
    mount.driver.closeDirectoryCursor?.(page.nextCursor)
  }
  return page
}

/** Resolve canonical realpath relative to an optional directory ref (rooted or confined). */
export async function realpathAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<Uint8Array> {
  if (rawPath.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty path")
  if (options.cwd !== undefined && rawPath[0] === 0x2f) {
    throw new VfsErrnoError(Errno.EPERM, "Absolute path not permitted in relative realpath")
  }
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  const rooted = options.rooted ?? true
  const target = await resolveRealpathTarget(host, rawPath, caller, options.cwd, rooted)
  const canonical = await formatCanonicalTarget(target, caller)
  if (rooted || !options.cwd) return canonical
  return stripConfinedPrefix(host, options.cwd, canonical, caller)
}

interface RealpathTarget {
  readonly mount: MountNode
  readonly dirIno: bigint
  readonly leaf?: Uint8Array
}

async function resolveRealpathTarget(
  host: WasiEngineHost,
  rawPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
): Promise<RealpathTarget> {
  const policy = host.policyFor(caller, true, cwd, rooted)
  const direct = await host.resolve(rawPath, { ...policy, allowMissingLeaf: false })
  if (direct.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (direct.inode.kind === NodeKinds.DIRECTORY) {
    return { mount: direct.mount, dirIno: direct.inode.ino }
  }
  return resolveLeafThroughSymlinks(host, rawPath, caller, cwd, rooted)
}

async function resolveLeafThroughSymlinks(
  host: WasiEngineHost,
  initialPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
): Promise<RealpathTarget> {
  let curPath = initialPath
  let curCwd = cwd
  for (let depth = 0; depth <= SYMLOOP_MAX; depth++) {
    const parentInfo = await host.openParentRoot(curPath, caller, curCwd, rooted)
    try {
      const mount = requireMount(host, parentInfo.mountId)
      const found = await mount.driver.lookup(
        caller,
        parentInfo.parentRoot.rootInode,
        parentInfo.leaf,
      )
      if (!found) throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
      if (found.inode.kind === NodeKinds.DIRECTORY) {
        return { mount, dirIno: found.inode.ino }
      }
      if (found.inode.kind !== NodeKinds.SYMLINK) {
        return { mount, dirIno: parentInfo.parentRoot.rootInode, leaf: parentInfo.leaf }
      }
      if (depth === SYMLOOP_MAX) {
        throw new VfsErrnoError(Errno.ELOOP, "Too many symbolic links")
      }
      const link = await mount.driver.readlink(caller, found.inode.ino)
      curPath = link.target
      curCwd = { mountId: mount.id, dirIno: parentInfo.parentRoot.rootInode }
    } finally {
      await parentInfo.parentRoot.close()
    }
  }
  throw new VfsErrnoError(Errno.ELOOP, "Too many symbolic links")
}

async function formatCanonicalTarget(
  target: RealpathTarget,
  caller: CallerContext,
): Promise<Uint8Array> {
  const dirPath = await reconstructCanonicalDirPath(target.mount, target.dirIno, caller)
  if (!target.leaf) return dirPath
  const isRoot = dirPath.byteLength === 1 && dirPath[0] === 0x2f
  const out = new Uint8Array(dirPath.byteLength + (isRoot ? 0 : 1) + target.leaf.byteLength)
  out.set(dirPath, 0)
  let pos = dirPath.byteLength
  if (!isRoot) out[pos++] = 0x2f
  out.set(target.leaf, pos)
  return out
}

async function stripConfinedPrefix(
  host: WasiEngineHost,
  cwd: RetainedDirRef,
  canonical: Uint8Array,
  caller: CallerContext,
): Promise<Uint8Array> {
  const mount = requireMount(host, cwd.mountId)
  const base = await reconstructCanonicalDirPath(mount, cwd.dirIno, caller)
  if (bytesEqualSlice(canonical, base, 0, canonical.byteLength)) return DOT_BYTES
  const isBaseRoot = base.byteLength === 1 && base[0] === 0x2f
  const prefixLen = isBaseRoot ? 1 : base.byteLength + 1
  if (canonical.byteLength < prefixLen || !bytesEqualSlice(canonical, base, 0, base.byteLength)) {
    throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
  }
  if (!isBaseRoot && canonical[base.byteLength] !== 0x2f) {
    throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
  }
  return joinPathComponents([canonical.subarray(prefixLen)], false)
}

function bytesEqualSlice(a: Uint8Array, b: Uint8Array, start: number, len: number): boolean {
  if (len !== b.byteLength || start + len > a.byteLength) return false
  for (let i = 0; i < len; i++) {
    if (a[start + i] !== b[i]) return false
  }
  return true
}

function requireMount(host: WasiEngineHost, mountId: string): MountNode {
  const mount = host.getMount(mountId)
  if (!mount) throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active")
  return mount
}

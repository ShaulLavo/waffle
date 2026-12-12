import { decodePathBytes } from "../core/path-bytes.js"
import { bytesEqual, encodeBytePath } from "./bytes.js"
import {
  reconstructCanonicalDirPath,
  type ExistingTarget,
  type MountNode,
  type ResolvePolicy,
  type RetainedDirRef,
} from "./engine-helpers.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "./errno.js"
import { readFromRevision } from "./ofd.js"
import {
  ACCESS_EXEC,
  assertOwnerOrRoot,
  assertWritableMount,
  checkInodeAccess,
  normalizeChmodMode,
} from "./permissions.js"
import {
  WatchChangeKind,
  MutationKind,
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  DriverKind,
  EXEC_LEASE_PREFIX_BYTES,
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type ContentRoot,
  type ContentVersion,
  type FileIdentity,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type NamespaceVersion,
  type NodeKind,
  type VfsExecutableLease,
  type VfsExecutableProbe,
} from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"

const MAX_ROLLBACK_RETRIES = 8

export interface FileRevisionMatchFilter {
  readonly fileIdentity: FileIdentity
  readonly contentVersion?: ContentVersion
}

export type MatchedFileContent =
  | {
      readonly matched: true
      readonly file: FileIdentity
      readonly contentVersion: ContentVersion
    }
  | { readonly matched: false }

export interface FileIdentityRevision {
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
}

export const DEFAULT_EXEC_CALLER: CallerContext = Object.freeze({
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
  groups: [],
  contextKey: 1,
  umask: 0,
})

export interface AcquireExecutableOptions {
  readonly cwd?: RetainedDirRef
  readonly allowRelative?: boolean
}

export interface EngineHostOpsBridge {
  requireRootMount(): MountNode
  unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
  ): ResolvePolicy
  resolveExisting(rawPath: Uint8Array, policy: ResolvePolicy): Promise<ExistingTarget>
  readResolvedLink(target: ExistingTarget, caller: CallerContext): Promise<Uint8Array>
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>
  rollbackEpoch(): number
  emitMutationAndInvalidate(event: {
    readonly mountId: MountId
    readonly driver: FilesystemDriver
    readonly mutation: bigint
    readonly kind: "metadata"
    readonly entryKind: NodeKind
    readonly file: FileIdentity
    readonly inode: InodeId
  }): Promise<void>
  retainMountRef(mountId: MountId): void
  releaseMountRef(mountId: MountId): Promise<void>
}

interface PinnedExecutableTarget {
  readonly driver: FilesystemDriver
  readonly mountId: MountId
  readonly rev: ContentRoot
  readonly path: string
  readonly entryVersion: NamespaceVersion
}

/**
 * Linearized executable admission: resolves `path` (following symlinks), enforces ancestor search,
 * `S_ISREG`, `X_OK`, and real mount `noexec`, pins an immutable `ContentRoot` + mount ref inside
 * `runSerializedMutation`, retries the entire walk on any namespace rollback or metadata drift,
 * and reads the 260-byte prefix outside the mutation turn.
 */
export async function acquireExecutableLeaseOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  caller: CallerContext = DEFAULT_EXEC_CALLER,
  options?: AcquireExecutableOptions,
): Promise<VfsExecutableLease | undefined> {
  const pinned = await resolveAndPinExecutable(bridge, path, caller, options)
  if (!pinned) return undefined
  let prefix: Uint8Array
  try {
    prefix = await readExecutablePrefix(pinned.driver, pinned.rev)
  } catch (err) {
    pinned.driver.releaseRevision(pinned.rev)
    await bridge.releaseMountRef(pinned.mountId)
    throw err
  }
  return buildExecutableLease(bridge, pinned, prefix)
}

/**
 * Unpinned executable probe: executes the exact same linearized walk/permission/`noexec` check and
 * prefix read as `acquireExecutableLeaseOp`, then releases `ContentRoot` and `mountRef` before
 * returning so callers hold zero open kernel handles.
 */
export async function probeExecutableOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  caller: CallerContext = DEFAULT_EXEC_CALLER,
  options?: AcquireExecutableOptions,
): Promise<VfsExecutableProbe | undefined> {
  const pinned = await resolveAndPinExecutable(bridge, path, caller, options)
  if (!pinned) return undefined
  try {
    const prefix = await readExecutablePrefix(pinned.driver, pinned.rev)
    return toExecutableProbe(pinned, prefix)
  } finally {
    pinned.driver.releaseRevision(pinned.rev)
    await bridge.releaseMountRef(pinned.mountId)
  }
}

/**
 * Linearized identity lookup for host binding (`registerProgram`): follows symlinks, checks no
 * `X_OK` bit, and returns `{ fileIdentity, contentVersion }` for a regular file or `undefined`.
 */
export function statFileIdentityOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
): Promise<FileIdentityRevision | undefined> {
  const raw = encodeBytePath(path)
  if (raw.byteLength === 0 || raw[0] !== 0x2f) {
    return Promise.reject(
      new VfsErrnoError(Errno.EINVAL, "File identity lookup requires an absolute path"),
    )
  }
  return bridge.runSerializedMutation(async () => {
    const root = bridge.requireRootMount()
    for (let attempt = 0; attempt < MAX_ROLLBACK_RETRIES; attempt++) {
      const epochBefore = bridge.rollbackEpoch()
      let target: ExistingTarget | undefined
      try {
        target = await bridge.resolveExisting(raw, bridge.unconfinedPolicy(root, ROOT_CALLER, true))
      } catch (err) {
        if (bridge.rollbackEpoch() !== epochBefore) continue
        if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.ENOTDIR)) {
          return undefined
        }
        throw err
      }
      if (bridge.rollbackEpoch() !== epochBefore) continue
      if (target.inode.kind !== NodeKinds.FILE) return undefined
      return {
        fileIdentity: target.inode.fileIdentity,
        contentVersion: target.inode.contentVersion,
      }
    }
    throw new VfsErrnoError(Errno.EIO, "File identity lookup exceeded rollback retries")
  })
}

async function resolveAndPinExecutable(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  caller: CallerContext,
  options?: AcquireExecutableOptions,
): Promise<PinnedExecutableTarget | undefined> {
  const raw = encodeBytePath(path)
  const allowRelative = options?.allowRelative === true || options?.cwd !== undefined
  if (raw.byteLength === 0 || (!allowRelative && raw[0] !== 0x2f)) {
    throw new VfsErrnoError(Errno.EINVAL, "Path resolution requires an absolute path")
  }
  return bridge.runSerializedMutation(async () => {
    for (let attempt = 0; attempt < MAX_ROLLBACK_RETRIES; attempt++) {
      const outcome = await attemptPinExecutable(bridge, raw, caller, options?.cwd)
      if (outcome.kind === "retry") continue
      return outcome.target
    }
    throw new VfsErrnoError(Errno.EIO, "Executable lease acquisition exceeded rollback retries")
  })
}

async function attemptPinExecutable(
  bridge: EngineHostOpsBridge,
  raw: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
): Promise<
  | { readonly kind: "done"; readonly target: PinnedExecutableTarget | undefined }
  | { readonly kind: "retry" }
> {
  const epochBefore = bridge.rollbackEpoch()
  const root = bridge.requireRootMount()
  let finalParent:
    | { readonly mount: MountNode; readonly ino: InodeId; readonly leaf: Uint8Array }
    | undefined
  let target: ExistingTarget
  try {
    target = await bridge.resolveExisting(raw, {
      ...bridge.unconfinedPolicy(root, caller, true, cwd),
      onFinalParent: (mount, ino, leaf) => {
        finalParent = { mount, ino, leaf }
      },
    })
  } catch (err) {
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT)
      return { kind: "done", target: undefined }
    throw err
  }
  if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
  if (target.inode.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EACCES, "Executable target is not a regular file")
  }
  try {
    checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags)
  } catch (err) {
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    throw err
  }
  let canonicalPath: string
  try {
    canonicalPath = await formatResolvedLeafPath(finalParent, caller)
  } catch (err) {
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    throw err
  }
  if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
  const driver = target.mount.driver
  bridge.retainMountRef(target.mount.id)
  let rev: ContentRoot
  try {
    rev = await driver.captureRevision(caller, target.inode.ino)
  } catch (err) {
    await bridge.releaseMountRef(target.mount.id)
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) {
      throw new VfsErrnoError(Errno.EACCES, "Executable target does not support revision leases")
    }
    throw err
  }
  const consistent =
    bridge.rollbackEpoch() === epochBefore &&
    rev.metadataVersion === target.inode.metadataVersion &&
    rev.fileIdentity === target.inode.fileIdentity
  if (!consistent) {
    driver.releaseRevision(rev)
    await bridge.releaseMountRef(target.mount.id)
    return { kind: "retry" }
  }
  return {
    kind: "done",
    target: {
      driver,
      mountId: target.mount.id,
      rev,
      path: canonicalPath,
      entryVersion: target.entryVersion,
    },
  }
}

async function readExecutablePrefix(
  driver: FilesystemDriver,
  rev: ContentRoot,
): Promise<Uint8Array> {
  const prefixLen =
    rev.size >= BigInt(EXEC_LEASE_PREFIX_BYTES) ? EXEC_LEASE_PREFIX_BYTES : Number(rev.size)
  if (prefixLen === 0) return new Uint8Array(0)
  const buf = new Uint8Array(prefixLen)
  const read = await readFromRevision(driver, rev, buf, 0n)
  return read === prefixLen ? buf : buf.subarray(0, read)
}

function toExecutableProbe(pinned: PinnedExecutableTarget, prefix: Uint8Array): VfsExecutableProbe {
  return {
    path: pinned.path,
    ...(pinned.driver.kind === DriverKind.HOST ? { hostMount: true } : {}),
    fileIdentity: pinned.rev.fileIdentity,
    contentVersion: pinned.rev.contentVersion,
    metadataVersion: pinned.rev.metadataVersion,
    entryVersion: pinned.entryVersion,
    size: pinned.rev.size,
    ...(pinned.rev.verifiedDigest !== undefined
      ? { verifiedDigest: pinned.rev.verifiedDigest }
      : {}),
    ...(pinned.rev.reusable === false ? { reusable: false } : {}),
    prefix,
  }
}

function buildExecutableLease(
  bridge: EngineHostOpsBridge,
  pinned: PinnedExecutableTarget,
  prefix: Uint8Array,
): VfsExecutableLease {
  let released = false
  let releasing: Promise<void> | undefined
  return {
    ...toExecutableProbe(pinned, prefix),
    async readAll(maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
      if (released) throw new VfsErrnoError(Errno.EBADF, "Executable lease has been released")
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Invalid executable read limit")
      }
      if (pinned.rev.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(Errno.ENOMEM, "Executable image exceeds maximum read size")
      }
      const total = Number(pinned.rev.size)
      const buffer = new ArrayBuffer(total)
      const bytes = new Uint8Array(buffer)
      if (total === 0) return bytes
      const read = await readFromRevision(pinned.driver, pinned.rev, bytes, 0n)
      if (read !== total) {
        throw new VfsErrnoError(Errno.EIO, "Short read on pinned executable revision")
      }
      return bytes
    },
    release(): Promise<void> {
      if (releasing) return releasing
      released = true
      pinned.driver.releaseRevision(pinned.rev)
      releasing = bridge.releaseMountRef(pinned.mountId)
      return releasing
    },
  }
}

/**
 * Host `chmod`: resolves across the full page namespace as `ROOT_CALLER` (following symlinks)
 * and mutates the target inode under a single serialized mutation lock.
 */
export async function chmodPathOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid mode: ${mode}`)
  }
  if ((mode & 0o6000) !== 0) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Set-user-ID and set-group-ID bits are not supported")
  }
  await bridge.runSerializedMutation(async () => {
    const root = bridge.requireRootMount()
    const target = await bridge.resolveExisting(
      encodeBytePath(path),
      bridge.unconfinedPolicy(root, caller, true),
    )
    assertWritableMount(target.mount.flags)
    assertOwnerOrRoot(caller, target.inode)
    if ((mode & 0o1000) !== 0 && target.inode.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Sticky bit is only supported on directories")
    }
    const normalized = normalizeChmodMode(caller, target.inode, mode)
    const applied = await target.mount.driver.apply(caller, {
      kind: MutationKind.CHMOD,
      inode: target.inode.ino,
      mode: normalized,
    })
    const updated = applied.inode ?? target.inode
    await bridge.emitMutationAndInvalidate({
      mountId: target.mount.id,
      driver: target.mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: updated.kind,
      file: updated.fileIdentity,
      inode: updated.ino,
    })
  })
}

/** A host rewrite can leave both pieces of a program binding key unchanged. */
export function assertProgramMount(driver: FilesystemDriver | undefined): void {
  if (!driver) throw new VfsErrnoError(Errno.ENOENT, "Program mount disappeared")
  if (driver.kind === DriverKind.HOST) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Host directories do not support program bindings")
  }
}

interface PinnedMatchTarget {
  readonly driver: FilesystemDriver
  readonly mountId: MountId
  readonly rev: ContentRoot
}

/**
 * Read-only, bounded, no-follow `ROOT_CALLER` check that `path` is a regular file whose live
 * revision matches `expected` bytes (and optionally one of `ifRevisions`). Resolves and pins
 * inside `runSerializedMutation` with rollback-epoch and identity validation, then compares the
 * immutable pinned bytes outside the mutation lock.
 */
export async function matchFileContentOp(
  bridge: EngineHostOpsBridge,
  path: BytePath,
  expected: Uint8Array,
  ifRevisions?: readonly FileRevisionMatchFilter[],
): Promise<MatchedFileContent> {
  if (ifRevisions !== undefined && ifRevisions.length === 0) return { matched: false }
  const raw = encodeBytePath(path)
  const pinned = await bridge.runSerializedMutation(async () => {
    for (let attempt = 0; attempt < MAX_ROLLBACK_RETRIES; attempt++) {
      const outcome = await attemptPinNoFollowFile(bridge, raw)
      if (outcome.kind === "retry") continue
      return outcome.target
    }
    throw new VfsErrnoError(Errno.EIO, "File content match exceeded rollback retries")
  })
  if (!pinned) return { matched: false }
  try {
    return await pinnedRevisionMatchesExpected(pinned.driver, pinned.rev, expected, ifRevisions)
  } finally {
    pinned.driver.releaseRevision(pinned.rev)
    await bridge.releaseMountRef(pinned.mountId)
  }
}

async function attemptPinNoFollowFile(
  bridge: EngineHostOpsBridge,
  raw: Uint8Array,
): Promise<
  | { readonly kind: "done"; readonly target: PinnedMatchTarget | undefined }
  | { readonly kind: "retry" }
> {
  const epochBefore = bridge.rollbackEpoch()
  const root = bridge.requireRootMount()
  let target: ExistingTarget | undefined
  try {
    target = await resolveNoFollowTarget(bridge, root, raw)
  } catch (err) {
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    throw err
  }
  if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
  if (!target) return { kind: "done", target: undefined }
  const driver = target.mount.driver
  assertProgramMount(driver)
  if (target.inode.kind !== NodeKinds.FILE) return { kind: "done", target: undefined }
  bridge.retainMountRef(target.mount.id)
  let rev: ContentRoot
  try {
    rev = await driver.captureRevision(ROOT_CALLER, target.inode.ino)
  } catch (err) {
    await bridge.releaseMountRef(target.mount.id)
    if (bridge.rollbackEpoch() !== epochBefore) return { kind: "retry" }
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) {
      return { kind: "done", target: undefined }
    }
    throw err
  }
  const consistent =
    bridge.rollbackEpoch() === epochBefore &&
    rev.fileIdentity === target.inode.fileIdentity &&
    rev.metadataVersion === target.inode.metadataVersion
  if (!consistent) {
    driver.releaseRevision(rev)
    await bridge.releaseMountRef(target.mount.id)
    return { kind: "retry" }
  }
  return { kind: "done", target: { driver, mountId: target.mount.id, rev } }
}

async function resolveNoFollowTarget(
  bridge: EngineHostOpsBridge,
  root: MountNode,
  raw: Uint8Array,
): Promise<ExistingTarget | undefined> {
  try {
    return await bridge.resolveExisting(raw, bridge.unconfinedPolicy(root, ROOT_CALLER, false))
  } catch (err) {
    if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.ENOTDIR)) {
      return undefined
    }
    throw err
  }
}

async function formatResolvedLeafPath(
  parent:
    | { readonly mount: MountNode; readonly ino: InodeId; readonly leaf: Uint8Array }
    | undefined,
  caller: CallerContext,
): Promise<string> {
  if (!parent) {
    throw new VfsErrnoError(Errno.ENOENT, "Resolved non-directory entry has no parent")
  }
  const parentDir = decodePathBytes(
    await reconstructCanonicalDirPath(parent.mount, parent.ino, caller),
  )
  const leaf = decodePathBytes(parent.leaf)
  return `${parentDir === "/" ? "" : parentDir}/${leaf}`
}

function matchesRevisionFilter(
  rev: ContentRoot,
  ifRevisions: readonly FileRevisionMatchFilter[] | undefined,
): boolean {
  if (ifRevisions === undefined) return true
  for (const filter of ifRevisions) {
    if (filter.fileIdentity !== rev.fileIdentity) continue
    if (filter.contentVersion !== undefined && filter.contentVersion !== rev.contentVersion) {
      continue
    }
    return true
  }
  return false
}

async function pinnedRevisionMatchesExpected(
  driver: FilesystemDriver,
  rev: ContentRoot,
  expected: Uint8Array,
  ifRevisions?: readonly FileRevisionMatchFilter[],
): Promise<MatchedFileContent> {
  if (!matchesRevisionFilter(rev, ifRevisions)) return { matched: false }
  if (rev.size !== BigInt(expected.byteLength)) return { matched: false }
  if (expected.byteLength === 0) {
    return { matched: true, file: rev.fileIdentity, contentVersion: rev.contentVersion }
  }
  const buf = new Uint8Array(expected.byteLength)
  if (!(await revisionHolds(driver, rev, buf, expected))) return { matched: false }
  return { matched: true, file: rev.fileIdentity, contentVersion: rev.contentVersion }
}

/** Whether `rev` reads as `expected`. A revision whose file changed mid-read (`ESTALE`) does not. */
async function revisionHolds(
  driver: FilesystemDriver,
  rev: ContentRoot,
  buf: Uint8Array,
  expected: Uint8Array,
): Promise<boolean> {
  try {
    const n = await readFromRevision(driver, rev, buf, 0n)
    return n === buf.byteLength && bytesEqual(buf, expected)
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ESTALE) return false
    throw err
  }
}

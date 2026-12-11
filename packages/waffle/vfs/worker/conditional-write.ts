import { bytesEqual, concatBytes, encodeBytePath } from "../bytes.js"
import { DiskfsDriver } from "../diskfs/engine.js"
import type { VfsEngine } from "../engine.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import { readFromRevision } from "../ofd.js"
import { ACCESS_EXEC, ACCESS_WRITE, checkInodeAccess } from "../permissions.js"
import type { RootedPublishContext, VfsRootedFilesystem } from "../rooted.js"
import { TmpfsDriver } from "../tmpfs.js"
import {
  WatchChangeKind,
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  ROOT_CALLER,
  type CallerContext,
  type CommitReceipt,
  type ContentVersion,
  type EntryVersion,
  type FileIdentity,
  type InodeId,
} from "../types.js"
import { type KernelRequestType, type KernelWorkerRequest } from "./protocol.js"
import { NodeKinds } from "../../core/node-kinds.js"

/** Rights are judged in `replacesExisting` or `matchReplaceCandidate`, against the entry found. */
export const HOST_PUBLISH = { followFinalSymlink: false, requireParentWrite: false } as const

const PUBLISH_MOUNT_FLAGS = { readOnly: false, noexec: false, nodev: false } as const

export interface HostPublish {
  readonly root: VfsRootedFilesystem
  readonly leaf: Uint8Array
  readonly bytes: Uint8Array
  readonly mode: number
  readonly exclusive: boolean
}

/** Remove a regular file only if it still holds `expected` (and optional exact revision). */
export async function removeWholeFileIfContentMatches(
  engine: VfsEngine,
  path: string,
  expected: Uint8Array,
  ifIdentity?: FileIdentity,
  ifContentVersion?: ContentVersion,
): Promise<boolean> {
  const parent = await engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER)
  try {
    if (parent.trailingSlash) return false
    const st = await parent.parentRoot.stat(parent.leaf, { follow: false })
    if (st.kind !== NodeKinds.FILE) return false
    const current = await parent.parentRoot.readFile(parent.leaf, {
      maxBytes: Math.max(1, expected.byteLength),
    })
    if (ifIdentity !== undefined && current.version.file !== ifIdentity) return false
    if (ifContentVersion !== undefined && current.version.content !== ifContentVersion) {
      return false
    }
    if (!bytesEqual(current.bytes, expected)) return false
    return await parent.parentRoot.unlink(parent.leaf, { ifVersion: current.version })
  } catch (err) {
    if (
      isVfsErrnoError(err) &&
      (err.errno === Errno.ENOENT ||
        err.errno === Errno.ESTALE ||
        err.errno === Errno.EEXIST ||
        err.errno === Errno.EINVAL ||
        err.errno === Errno.ERANGE)
    ) {
      return false
    }
    throw err
  } finally {
    await parent.parentRoot.close()
  }
}

/** A host-created file belongs to the default guest user so guest programs can rewrite it. */
export function newFile(publish: HostPublish) {
  return { mode: publish.mode, uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID, exclusive: true }
}

/**
 * Decided under the mutation lock with the host caller's rights, as `open(O_CREAT)` judges
 * them: an existing regular file keeps its inode and needs write permission on itself; only a
 * new file needs write permission on its directory.
 */
export async function replacesExisting(
  ctx: RootedPublishContext,
  publish: HostPublish,
  caller: CallerContext,
): Promise<boolean> {
  checkInodeAccess(caller, ctx.parent, ACCESS_EXEC, PUBLISH_MOUNT_FLAGS)
  const found = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf)
  if (!found) {
    checkInodeAccess(caller, ctx.parent, ACCESS_WRITE, PUBLISH_MOUNT_FLAGS)
    return false
  }
  if (publish.exclusive) throw new VfsErrnoError(Errno.EEXIST, "File exists")
  if (found.inode.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace a directory")
  }
  checkInodeAccess(caller, found.inode, ACCESS_WRITE, PUBLISH_MOUNT_FLAGS)
  return true
}

export function emitHostPublish(
  ctx: RootedPublishContext,
  replace: boolean,
  ino: InodeId,
  published: { readonly mutationSeq: bigint; readonly entryVersion: EntryVersion },
): Promise<void> {
  return ctx.emitMutation(
    replace ? WatchChangeKind.MODIFY : WatchChangeKind.CREATE,
    "file",
    ino,
    published.entryVersion.file,
    published.mutationSeq,
    ctx.parent.ino,
    ctx.leaf,
  )
}

/** Where a symlink at `link` points: absolute targets as-is, relative ones from its directory. */
export function symlinkReferent(link: Uint8Array, target: Uint8Array): Uint8Array {
  if (target[0] === 0x2f) return target
  let end = link.byteLength
  while (end > 1 && link[end - 1] === 0x2f) end--
  const slash = link.lastIndexOf(0x2f, end - 1)
  return concatBytes([link.subarray(0, slash + 1), target])
}

function hasErrno(err: unknown, errno: number): boolean {
  return isVfsErrnoError(err) && err.errno === errno
}

export function validateWriteFileRequest(
  req: Extract<KernelWorkerRequest, { readonly type: typeof KernelRequestType.WRITE_FILE }>,
): void {
  if (req.ifContent !== undefined && !(req.ifContent instanceof Uint8Array)) {
    throw new VfsErrnoError(Errno.EINVAL, "writeFile ifContent must be a Uint8Array")
  }
  if (req.ifIdentity !== undefined && (typeof req.ifIdentity !== "string" || !req.ifIdentity)) {
    throw new VfsErrnoError(Errno.EINVAL, "writeFile ifIdentity must be a non-empty string")
  }
  if (req.ifIdentity !== undefined && req.ifContent === undefined) {
    throw new VfsErrnoError(Errno.EINVAL, "writeFile ifIdentity requires ifContent")
  }
  if (
    req.ifContentVersion !== undefined &&
    (typeof req.ifContentVersion !== "string" || !req.ifContentVersion)
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "writeFile ifContentVersion must be a non-empty string")
  }
  if (req.ifContentVersion !== undefined && req.ifContent === undefined) {
    throw new VfsErrnoError(Errno.EINVAL, "writeFile ifContentVersion requires ifContent")
  }
  if (req.ifContent !== undefined && (req.exclusive === true || req.mode !== undefined)) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "writeFile ifContent cannot be combined with exclusive or mode",
    )
  }
  if (req.mode === undefined) return
  if (
    typeof req.mode !== "number" ||
    !Number.isInteger(req.mode) ||
    req.mode < 0 ||
    req.mode > 0o777
  ) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid writeFile mode: ${req.mode}`)
  }
}

export function validateMatchFileRequest(
  req: Extract<KernelWorkerRequest, { readonly type: typeof KernelRequestType.MATCH_FILE_CONTENT }>,
): void {
  if (!(req.expected instanceof Uint8Array)) {
    throw new VfsErrnoError(Errno.EINVAL, "matchFileContent expected must be a Uint8Array")
  }
  if (req.ifRevisions === undefined) return
  if (!Array.isArray(req.ifRevisions)) {
    throw new VfsErrnoError(Errno.EINVAL, "matchFileContent ifRevisions must be an array")
  }
  for (const rev of req.ifRevisions) {
    if (!rev || typeof rev.fileIdentity !== "string" || !rev.fileIdentity) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "matchFileContent fileIdentity must be a non-empty string",
      )
    }
    if (
      rev.contentVersion !== undefined &&
      (typeof rev.contentVersion !== "string" || !rev.contentVersion)
    ) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "matchFileContent contentVersion must be a non-empty string",
      )
    }
  }
}

export interface ConditionalReplaceResult {
  readonly durable: boolean
  readonly file: FileIdentity
  readonly contentVersion: ContentVersion
}

/**
 * Conditional whole-file replacement (`ifContent` + optional `ifIdentity`/`ifContentVersion`)
 * without following a final symlink and without creating a missing file or directory.
 */
export async function replaceWholeFileIfMatches(
  engine: VfsEngine,
  path: string,
  bytes: Uint8Array,
  durable: boolean,
  ifContent: Uint8Array,
  ifIdentity: FileIdentity | undefined,
  ifContentVersion: ContentVersion | undefined,
): Promise<ConditionalReplaceResult> {
  const target = encodeBytePath(path)
  if (isDirectoryLeaf(lastComponent(target))) {
    throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile requires a regular file")
  }
  const parent = await openConditionalParent(engine, target)
  try {
    if (parent.trailingSlash) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile requires a regular file")
    }
    const driver = engine.getDriverForMount(parent.mountId)
    if (durable && !(driver instanceof DiskfsDriver)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `A ${driver?.kind} mount cannot commit durably`)
    }
    if (driver instanceof TmpfsDriver) {
      return await publishConditionalTmpfs(
        engine,
        driver,
        parent.parentRoot,
        parent.leaf,
        bytes,
        ifContent,
        ifIdentity,
        ifContentVersion,
      )
    }
    if (driver instanceof DiskfsDriver) {
      return await publishConditionalDiskfs(
        engine,
        driver,
        parent.mountId,
        parent.parentRoot,
        parent.leaf,
        bytes,
        durable,
        ifContent,
        ifIdentity,
        ifContentVersion,
      )
    }
    return await rejectConditionalUnsupported(engine, parent.parentRoot, parent.leaf)
  } finally {
    await parent.parentRoot.close()
  }
}

async function openConditionalParent(engine: VfsEngine, target: Uint8Array) {
  try {
    return await engine.openParentRootForPath(target, ROOT_CALLER)
  } catch (err) {
    if (hasErrno(err, Errno.ENOENT) || hasErrno(err, Errno.ENOTDIR)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target does not exist")
    }
    throw err
  }
}

async function publishConditionalTmpfs(
  engine: VfsEngine,
  driver: TmpfsDriver,
  root: VfsRootedFilesystem,
  leaf: Uint8Array,
  bytes: Uint8Array,
  ifContent: Uint8Array,
  ifIdentity: FileIdentity | undefined,
  ifContentVersion: ContentVersion | undefined,
): Promise<ConditionalReplaceResult> {
  let file!: FileIdentity
  let contentVersion!: ContentVersion
  await engine.runRootedPublish(root, leaf, HOST_PUBLISH, async (ctx) => {
    if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed")
    const expectEntry = await matchReplaceCandidate(ctx, ifContent, ifIdentity, ifContentVersion)
    const published = replaceTmpfsWithExpected(driver, ctx, bytes, expectEntry)
    file = published.entryVersion.file
    contentVersion = published.entryVersion.content
    await emitHostPublish(ctx, true, published.inode.ino, published)
  })
  return { durable: false, file, contentVersion }
}

type DiskfsStage = Awaited<ReturnType<DiskfsDriver["openFileStage"]>>
type DiskfsCommitResult =
  | Awaited<ReturnType<DiskfsDriver["replaceContentFromStage"]>>
  | Awaited<ReturnType<DiskfsDriver["commitFileStage"]>>

/**
 * Shared diskfs staged publish lifecycle for both ordinary host writes and conditional
 * in-place replacements: stages bytes, runs the caller's publish callback under
 * `runRootedPublish`, aborts the stage on failure, and emits durable commit notifications.
 */
export async function runDiskfsStagedPublish<T>(
  engine: VfsEngine,
  driver: DiskfsDriver,
  root: VfsRootedFilesystem,
  leaf: Uint8Array,
  bytes: Uint8Array,
  stageMeta: Parameters<DiskfsDriver["openFileStage"]>[0],
  durable: boolean,
  commit: (
    ctx: RootedPublishContext,
    stage: DiskfsStage,
  ) => Promise<{
    readonly replace: boolean
    readonly committed: DiskfsCommitResult
    readonly value: T
  }>,
): Promise<{ readonly durable: boolean; readonly value: T }> {
  const stage = await driver.openFileStage(stageMeta)
  let durableCommitted = false
  let watermark: CommitReceipt | undefined
  let value!: T
  try {
    if (bytes.byteLength > 0) await driver.appendFileStage(stage, bytes)
    await engine.runRootedPublish(root, leaf, HOST_PUBLISH, async (ctx) => {
      if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed")
      const result = await commit(ctx, stage)
      value = result.value
      await emitHostPublish(ctx, result.replace, result.committed.targetIno, result.committed)
      durableCommitted =
        "durableCommitted" in result.committed ? result.committed.durableCommitted : durable
      watermark =
        ("durableWatermark" in result.committed ? result.committed.durableWatermark : undefined) ??
        result.committed.receipt
    })
  } catch (err) {
    await driver.abortFileStage(stage).catch(() => {})
    throw err
  }
  if (!durable || !watermark) return { durable: false, value }
  await engine.notifyDurableCommit(driver.volumeId, watermark)
  return { durable: durableCommitted && watermark.kind === "durable", value }
}

async function publishConditionalDiskfs(
  engine: VfsEngine,
  driver: DiskfsDriver,
  mountId: string,
  root: VfsRootedFilesystem,
  leaf: Uint8Array,
  bytes: Uint8Array,
  durable: boolean,
  ifContent: Uint8Array,
  ifIdentity: FileIdentity | undefined,
  ifContentVersion: ContentVersion | undefined,
): Promise<ConditionalReplaceResult> {
  if (engine.listMounts().find((mount) => mount.id === mountId)?.readOnly) {
    throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
  }
  const { durable: committedDurable, value } = await runDiskfsStagedPublish(
    engine,
    driver,
    root,
    leaf,
    bytes,
    { mode: 0o644, uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID },
    durable,
    async (ctx, stage) => {
      const expectEntry = await matchReplaceCandidate(ctx, ifContent, ifIdentity, ifContentVersion)
      const committed = await replaceDiskfsWithExpected(driver, stage, ctx, durable, expectEntry)
      return {
        replace: true,
        committed,
        value: {
          file: committed.entryVersion.file,
          contentVersion: committed.entryVersion.content,
        },
      }
    },
  )
  return { durable: committedDurable, file: value.file, contentVersion: value.contentVersion }
}

async function rejectConditionalUnsupported(
  engine: VfsEngine,
  root: VfsRootedFilesystem,
  leaf: Uint8Array,
): Promise<never> {
  await engine.runRootedPublish(root, leaf, HOST_PUBLISH, async () => {
    throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target does not match")
  })
  throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target does not match")
}

/** Whether `rev` holds `expected`. A revision whose file changed mid-read (`ESTALE`) does not. */
async function revisionBytesEqual(
  driver: RootedPublishContext["driver"],
  rev: Awaited<ReturnType<RootedPublishContext["driver"]["captureRevision"]>>,
  expected: Uint8Array,
): Promise<boolean> {
  if (rev.size !== BigInt(expected.byteLength)) return false
  if (expected.byteLength === 0) return true
  const buf = new Uint8Array(expected.byteLength)
  try {
    const n = await readFromRevision(driver, rev, buf, 0n)
    return n === buf.byteLength && bytesEqual(buf, expected)
  } catch (err) {
    if (hasErrno(err, Errno.ESTALE)) return false
    throw err
  }
}

async function matchReplaceCandidate(
  ctx: RootedPublishContext,
  ifContent: Uint8Array,
  ifIdentity: FileIdentity | undefined,
  ifContentVersion: ContentVersion | undefined,
): Promise<EntryVersion> {
  const found = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf)
  if (!found || found.inode.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target does not match")
  }
  if (ifIdentity !== undefined && found.inode.fileIdentity !== ifIdentity) {
    throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile identity does not match")
  }
  const rev = await ctx.driver.captureRevision(ROOT_CALLER, found.inode.ino)
  try {
    if (ifContentVersion !== undefined && rev.contentVersion !== ifContentVersion) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile contentVersion does not match")
    }
    if (!(await revisionBytesEqual(ctx.driver, rev, ifContent))) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile content does not match")
    }
    return {
      file: rev.fileIdentity,
      entry: found.entryVersion,
      content: rev.contentVersion,
      metadata: rev.metadataVersion,
    }
  } finally {
    ctx.driver.releaseRevision(rev)
  }
}

function replaceTmpfsWithExpected(
  driver: TmpfsDriver,
  ctx: RootedPublishContext,
  bytes: Uint8Array,
  expectEntry: EntryVersion,
) {
  try {
    return driver.replaceFileContent(ctx.parent.ino, ctx.leaf, bytes, { expectEntry })
  } catch (err) {
    if (hasErrno(err, Errno.ESTALE)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target changed")
    }
    throw err
  }
}

async function replaceDiskfsWithExpected(
  driver: DiskfsDriver,
  stage: Awaited<ReturnType<DiskfsDriver["openFileStage"]>>,
  ctx: RootedPublishContext,
  durable: boolean,
  expectEntry: EntryVersion,
) {
  try {
    return await driver.replaceContentFromStage(stage, ctx.parent.ino, ctx.leaf, {
      durable,
      expectEntry,
    })
  } catch (err) {
    if (hasErrno(err, Errno.ESTALE)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional writeFile target changed")
    }
    throw err
  }
}

export function isDirectoryLeaf(leaf: Uint8Array): boolean {
  if (leaf.byteLength === 0) return true
  if (leaf.byteLength > 2 || leaf[0] !== 0x2e) return false
  return leaf.byteLength === 1 || leaf[1] === 0x2e
}

/** The final component of `path`, ignoring trailing slashes; empty for the root. */
export function lastComponent(path: Uint8Array): Uint8Array {
  let end = path.byteLength
  while (end > 0 && path[end - 1] === 0x2f) end--
  return path.subarray(path.lastIndexOf(0x2f, end - 1) + 1, end)
}

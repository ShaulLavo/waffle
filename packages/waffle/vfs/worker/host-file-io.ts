import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { encodeBytePath } from "../bytes.js"
import { DiskfsDriver } from "../diskfs/engine.js"
import { assertProgramMount } from "../engine-host-ops.js"
import type { VfsEngine } from "../engine.js"
import type { VfsOpenFile } from "../ofd.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { TmpfsDriver } from "../tmpfs.js"
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  type CallerContext,
  type ContentVersion,
  type FileIdentity,
} from "../types.js"
import {
  emitHostPublish,
  HOST_PUBLISH,
  isDirectoryLeaf,
  lastComponent,
  newFile,
  replacesExisting,
  runDiskfsStagedPublish,
  symlinkReferent,
  type HostPublish,
} from "./conditional-write.js"
import type { KernelRequestType, KernelWorkerRequest } from "./protocol.js"

const MAX_WRITE_SYMLINK_HOPS = 40

/** The caller a page host request creates files as. */
export const HOST_CREATE_CALLER: CallerContext = {
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
  groups: [],
  contextKey: 1,
  umask: 0,
}

function hasErrno(err: unknown, errno: number): boolean {
  return isVfsErrnoError(err) && err.errno === errno
}

/** Read a whole file for a page host request, refusing directories and files over `maxBytes`. */
export async function readWholeFile(
  engine: VfsEngine,
  path: string,
  maxBytes = 16 * 1024 * 1024,
): Promise<Uint8Array> {
  const file = await engine.openPath(
    encodeBytePath(path),
    { access: OpenAccess.READ },
    HOST_CREATE_CALLER,
  )
  try {
    const st = await file.stat()
    if (st.kind === NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.EISDIR, `Cannot read directory: ${path}`)
    }
    // A generated file, such as one under `/proc`, reports size 0 until it is rendered.
    if (engine.getDriverForMount(file.mountId)?.renderFile) return await readToEnd(file, maxBytes)
    if (Number(st.size) > maxBytes) {
      throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`)
    }
    const out = new Uint8Array(Number(st.size))
    let off = 0
    while (off < out.byteLength) {
      const n = await file.read(out.subarray(off), { offset: BigInt(off) })
      if (n <= 0) break
      off += n
    }
    return off === out.byteLength ? out : out.subarray(0, off)
  } finally {
    await file.close()
  }
}

/** The first buffer of a read to end of file. */
const READ_TO_END_CHUNK_BYTES = 4096

/**
 * Every byte of a generated `file`, read until `read` returns 0, as Linux readers of `/proc` do.
 * Fails `ERANGE` past `maxBytes`.
 */
async function readToEnd(file: VfsOpenFile, maxBytes: number): Promise<Uint8Array> {
  let out = new Uint8Array(Math.min(READ_TO_END_CHUNK_BYTES, maxBytes))
  let off = 0
  for (;;) {
    if (off === out.byteLength) {
      if (!(await readsPast(file, off))) return out
      if (off >= maxBytes)
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`)
      out = grown(out, Math.min(Math.max(off * 2, READ_TO_END_CHUNK_BYTES), maxBytes))
    }
    const n = await file.read(out.subarray(off), { offset: BigInt(off) })
    // The reply is copied whole, so a short read returns only its bytes.
    if (n <= 0) return out.slice(0, off)
    off += n
  }
}

/** Whether `file` holds a byte at `offset`. */
async function readsPast(file: VfsOpenFile, offset: number): Promise<boolean> {
  return (await file.read(new Uint8Array(1), { offset: BigInt(offset) })) > 0
}

function grown(bytes: Uint8Array, length: number): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(length)
  next.set(bytes)
  return next
}

/**
 * Write a whole file for a page host request: published atomically on tmpfs and diskfs, written
 * in place on other mounts.
 */
export async function writeWholeFile(
  engine: VfsEngine,
  request: Extract<KernelWorkerRequest, { readonly type: typeof KernelRequestType.WRITE_FILE }>,
): Promise<{
  readonly durable: boolean
  readonly file?: FileIdentity
  readonly contentVersion?: ContentVersion
}> {
  const { path, bytes, durable = false, mode = 0o644, exclusive = false } = request
  const target = await writeTarget(engine, path, exclusive)
  if (isDirectoryLeaf(lastComponent(target))) {
    await engine.statPath(target)
    throw new VfsErrnoError(exclusive ? Errno.EEXIST : Errno.EISDIR, `Directory: ${path}`)
  }
  const parent = await engine.openParentRootForPath(target, HOST_CREATE_CALLER)
  try {
    if (parent.trailingSlash) throw new VfsErrnoError(Errno.EISDIR, `Not a file path: ${path}`)
    const driver = engine.getDriverForMount(parent.mountId)
    if (request.programMarker) assertProgramMount(driver)
    if (durable && !(driver instanceof DiskfsDriver)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `A ${driver?.kind} mount cannot commit durably`)
    }
    if (!(driver instanceof DiskfsDriver) && !(driver instanceof TmpfsDriver)) {
      await writeInPlace(engine, target, bytes, mode, exclusive)
      return { durable: false }
    }
    const publish = { root: parent.parentRoot, leaf: parent.leaf, bytes, mode, exclusive }
    if (driver instanceof TmpfsDriver) {
      const rev = await publishTmpfs(engine, driver, publish)
      return { durable: false, file: rev.file, contentVersion: rev.contentVersion }
    }
    return await publishDiskfs(engine, driver, publish, durable)
  } finally {
    await parent.parentRoot.close()
  }
}

async function publishTmpfs(
  engine: VfsEngine,
  driver: TmpfsDriver,
  publish: HostPublish,
): Promise<{ readonly file: FileIdentity; readonly contentVersion: ContentVersion }> {
  let file!: FileIdentity
  let contentVersion!: ContentVersion
  await engine.runRootedPublish(publish.root, publish.leaf, HOST_PUBLISH, async (ctx) => {
    if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed")
    const replace = await replacesExisting(ctx, publish, HOST_CREATE_CALLER)
    const published = replace
      ? driver.replaceFileContent(ctx.parent.ino, ctx.leaf, publish.bytes, {})
      : driver.publishStagedFile(ctx.parent.ino, ctx.leaf, publish.bytes, newFile(publish))
    file = published.entryVersion.file
    contentVersion = published.entryVersion.content
    await emitHostPublish(ctx, replace, published.inode.ino, published)
  })
  return { file, contentVersion }
}

async function publishDiskfs(
  engine: VfsEngine,
  driver: DiskfsDriver,
  publish: HostPublish,
  durable: boolean,
): Promise<{
  readonly durable: boolean
  readonly file: FileIdentity
  readonly contentVersion: ContentVersion
}> {
  const { durable: committedDurable, value } = await runDiskfsStagedPublish(
    engine,
    driver,
    publish.root,
    publish.leaf,
    publish.bytes,
    newFile(publish),
    durable,
    async (ctx, stage) => {
      const replace = await replacesExisting(ctx, publish, HOST_CREATE_CALLER)
      const committed = replace
        ? await driver.replaceContentFromStage(stage, ctx.parent.ino, ctx.leaf, { durable })
        : await driver.commitFileStage(stage, ctx.parent.ino, ctx.leaf, {
            exclusive: true,
            durable,
          })
      return {
        replace,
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

async function writeInPlace(
  engine: VfsEngine,
  target: Uint8Array,
  bytes: Uint8Array,
  mode: number,
  exclusive: boolean,
): Promise<void> {
  const file = await engine.openPath(
    target,
    { access: OpenAccess.WRITE, create: true, exclusive, truncate: !exclusive, mode },
    HOST_CREATE_CALLER,
  )
  try {
    for (let off = 0; off < bytes.byteLength;) {
      const n = await file.write(bytes.subarray(off), { offset: BigInt(off) })
      if (n <= 0) throw new VfsErrnoError(Errno.EIO, "Short write")
      off += n
    }
  } finally {
    await file.close()
  }
}

/**
 * The entry a write replaces. Final symlinks are followed and a dangling one names the file to
 * create, as `open(O_CREAT)` does; an exclusive create never follows one.
 */
async function writeTarget(
  engine: VfsEngine,
  path: string,
  exclusive: boolean,
): Promise<Uint8Array> {
  let target = encodeBytePath(path)
  if (exclusive) return target
  for (let hops = 0; hops < MAX_WRITE_SYMLINK_HOPS; hops++) {
    if ((await entryKind(engine, target)) !== NodeKinds.SYMLINK) return target
    target = symlinkReferent(target, await engine.readlinkPath(target))
  }
  throw new VfsErrnoError(Errno.ELOOP, `Too many symlinks writing ${path}`)
}

async function entryKind(engine: VfsEngine, path: Uint8Array): Promise<string | undefined> {
  try {
    return (await engine.statPath(path, { follow: false })).kind
  } catch (err) {
    if (hasErrno(err, Errno.ENOENT)) return undefined
    throw err
  }
}

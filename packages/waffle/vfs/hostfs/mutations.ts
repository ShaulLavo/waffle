import { NodeKinds } from "../../core/node-kinds.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { assertValidRange } from "../tmpfs-budget.js"
import { MutationKind, type AppliedMutation, type PreparedMutation } from "../types.js"
import { hostCall } from "./errors.js"
import { DataMode, type DataHandle, type HostCalls, type HostHandle } from "./host-calls.js"
import {
  assertWritableRecord,
  createEntry,
  linkEntry,
  removeDirectory,
  replaceSymlink,
  symlinkEntry,
  unlinkEntry,
  type MutationOutcome,
} from "./namespace.js"
import { hostDirectoryMode, hostFileMode, type HostRecord } from "./records.js"
import { renameEntry } from "./rename.js"
import type { HostTree } from "./tree.js"

type Mutation<Kind extends PreparedMutation["kind"]> = Extract<PreparedMutation, { kind: Kind }>

/** Write all of `bytes`, at `position`, or at the end of an append handle when it is undefined. */
async function writeFully(
  calls: HostCalls,
  handle: DataHandle,
  bytes: Uint8Array,
  position: bigint | undefined,
): Promise<void> {
  let written = 0
  while (written < bytes.byteLength) {
    const at = position === undefined ? undefined : position + BigInt(written)
    const count = await hostCall(calls.write(handle, bytes.subarray(written), at))
    if (count === 0) throw new VfsErrnoError(Errno.EIO, "The host wrote nothing")
    written += count
  }
}

async function write(tree: HostTree, tx: Mutation<"write">): Promise<MutationOutcome> {
  const record = tree.records.require(tx.inode)
  if (record.kind === NodeKinds.DIRECTORY) throw new VfsErrnoError(Errno.EISDIR, "Is a directory")
  const start = tx.append ? record.stat.size : tx.offset
  const length = tx.bytes.byteLength
  const end = assertValidRange(start, BigInt(length))
  if (length === 0) {
    return { inode: tree.view(record), bytesWritten: 0, newOffset: start, noMutation: true }
  }
  // An append goes through an `O_APPEND` handle, so it lands at the end whoever else writes.
  const mode = tx.append ? DataMode.APPEND : DataMode.WRITE
  const stat = await tree.data.use(record, mode, async (handle) => {
    await writeFully(tree.calls, handle, tx.bytes, tx.append ? undefined : tx.offset)
    return hostCall(tree.calls.fstat(handle))
  })
  tree.clock.applied(record, stat, { content: true, metadata: true })
  const newOffset = tx.append ? stat.size : end
  return { inode: tree.view(record), bytesWritten: length, newOffset }
}

async function truncate(tree: HostTree, tx: Mutation<"truncate">): Promise<MutationOutcome> {
  const record = tree.records.require(tx.inode)
  if (record.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "Not a regular file")
  }
  assertValidRange(tx.size, 0n)
  const stat = await tree.data.use(record, DataMode.WRITE, async (handle) => {
    await hostCall(tree.calls.truncate(handle, tx.size))
    return hostCall(tree.calls.fstat(handle))
  })
  tree.clock.applied(record, stat, { content: true, metadata: true })
  return { inode: tree.view(record) }
}

/** Run `change` on a handle naming exactly `record`, and record the host's stat after it. */
async function changeAttributes(
  tree: HostTree,
  record: HostRecord,
  change: (handle: HostHandle) => Promise<void>,
): Promise<MutationOutcome> {
  const stat = await tree.withHandle(record, async (handle) => {
    await change(handle)
    return hostCall(tree.calls.fstat(handle))
  })
  tree.clock.applied(record, stat, { metadata: true })
  return { inode: tree.view(record) }
}

async function chmod(tree: HostTree, tx: Mutation<"chmod">): Promise<MutationOutcome> {
  const record = tree.records.require(tx.inode)
  assertWritableRecord(record)
  if (tx.expectMetadata !== undefined || tx.expectContent !== undefined) {
    await tree.refresh(record)
    const metadataMoved =
      tx.expectMetadata !== undefined && record.metadataVersion !== tx.expectMetadata
    const contentMoved =
      tx.expectContent !== undefined && record.contentVersion !== tx.expectContent
    if (metadataMoved || contentMoved) {
      throw new VfsErrnoError(Errno.ESTALE, "The inode changed since it was read")
    }
  }
  // Linux has no mode on a symlink to change: `lchmod` fails the same way.
  if (record.kind === NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.ENOTSUP, "A symbolic link has no mode to change")
  }
  const mode = record.kind === NodeKinds.FILE ? hostFileMode(tx.mode) : hostDirectoryMode(tx.mode)
  return changeAttributes(tree, record, (handle) => hostCall(tree.calls.chmod(handle, mode)))
}

/** Set times; an omitted one is read back and written unchanged, as Node cannot omit it. */
async function setTimes(tree: HostTree, tx: Mutation<"setTimes">): Promise<MutationOutcome> {
  const record = tree.records.require(tx.inode)
  assertWritableRecord(record)
  return changeAttributes(tree, record, async (handle) => {
    const { atimeNs, mtimeNs } = tx
    const current =
      atimeNs === undefined || mtimeNs === undefined
        ? await hostCall(tree.calls.fstat(handle))
        : undefined
    const atime = atimeNs ?? current!.atimeNs
    const mtime = mtimeNs ?? current!.mtimeNs
    await hostCall(tree.calls.utimes(handle, atime, mtime))
  })
}

function run(tree: HostTree, tx: PreparedMutation): Promise<MutationOutcome> {
  switch (tx.kind) {
    case MutationKind.CREATE:
      return createEntry(tree, tx)
    case MutationKind.SYMLINK:
      return symlinkEntry(tree, tx)
    case MutationKind.LINK:
      return linkEntry(tree, tx)
    case MutationKind.UNLINK:
      return unlinkEntry(tree, tx)
    case MutationKind.RMDIR:
      return removeDirectory(tree, tx)
    case MutationKind.RENAME:
      return renameEntry(tree, tx)
    case MutationKind.WRITE:
      return write(tree, tx)
    case MutationKind.TRUNCATE:
      return truncate(tree, tx)
    case MutationKind.CHMOD:
      return chmod(tree, tx)
    case MutationKind.SET_TIMES:
      return setTimes(tree, tx)
    case MutationKind.REPLACE_SYMLINK:
      return replaceSymlink(tree, tx)
  }
}

/** The mount's mutations, numbered in the order they apply. */
export class HostMutations {
  private mutationSeq = 0n

  constructor(private readonly tree: HostTree) {}

  async apply(tx: PreparedMutation): Promise<AppliedMutation> {
    const outcome = await run(this.tree, tx)
    if (!outcome.noMutation) this.mutationSeq++
    return { ...outcome, mutationSeq: this.mutationSeq }
  }
}

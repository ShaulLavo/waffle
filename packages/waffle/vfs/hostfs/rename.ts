import { NodeKinds } from "../../core/node-kinds.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { PreparedMutation } from "../types.js"
import { hostCall, isErrno } from "./errors.js"
import type { PathHandle } from "./host-calls.js"
import { toHostName, type HostName } from "./names.js"
import { linksKeepInodeNumber } from "./fs-types.js"
import {
  applied,
  touchedDirectory,
  unlinked,
  writableDirectory,
  type MutationOutcome,
} from "./namespace.js"
import { sameHostInode, type HostRecord } from "./records.js"
import type { HostTree } from "./tree.js"

type RenameMutation = Extract<PreparedMutation, { kind: "rename" }>

/**
 * `link` failures that leave a no-replace rename of a file with no atomic way to happen: hard
 * links the host refuses (`fs.protected_hardlinks`), a filesystem without them, and the link
 * limit.
 */
const LINK_REFUSALS = [Errno.EPERM, Errno.EMLINK, Errno.ENOTSUP]

interface Move {
  readonly fromDir: PathHandle
  readonly fromName: HostName
  readonly toDir: PathHandle
  readonly toName: HostName
}

/** Remove the name a failed move linked, if it still names the source. */
async function undoLink(source: HostRecord, move: Move, tree: HostTree): Promise<void> {
  try {
    const stat = await hostCall(tree.calls.lstat(move.toDir, move.toName))
    if (sameHostInode(source, stat)) await hostCall(tree.calls.unlink(move.toDir, move.toName))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new VfsErrnoError(
      Errno.EIO,
      `A failed rename left a second name it could not remove: ${reason}`,
    )
  }
}

/**
 * A no-replace rename where the host has no atomic way to claim the destination. Node has no
 * `renameat2`, and checking that the destination is absent before a `rename` would overwrite
 * what a host process creates in between, so it fails as `renameat2` does on a filesystem
 * without `RENAME_NOREPLACE`, with nothing changed.
 */
function noAtomicNoReplace(): VfsErrnoError {
  return new VfsErrnoError(Errno.EINVAL, "The host filesystem cannot rename without replacing")
}

/**
 * Link the source at the destination, which fails `EEXIST` atomically if anything is there, then
 * unlink the source.
 */
async function linkThenUnlink(tree: HostTree, source: HostRecord, move: Move): Promise<void> {
  try {
    await hostCall(tree.calls.link(move.fromDir, move.fromName, move.toDir, move.toName))
  } catch (error) {
    if (LINK_REFUSALS.some((errno) => isErrno(error, errno))) throw noAtomicNoReplace()
    throw error
  }
  try {
    await hostCall(tree.calls.unlink(move.fromDir, move.fromName))
  } catch (error) {
    await undoLink(source, move, tree)
    throw error
  }
}

/**
 * Only a hard link can claim an absent destination atomically through Node. Directories cannot
 * be linked, and on overlayfs a link may give the file a different inode number.
 */
async function move(
  tree: HostTree,
  source: HostRecord,
  names: Move,
  noReplace: boolean,
): Promise<void> {
  if (noReplace) {
    if (source.kind === NodeKinds.DIRECTORY) throw noAtomicNoReplace()
    if (!linksKeepInodeNumber(source.fsType)) throw noAtomicNoReplace()
    return linkThenUnlink(tree, source, names)
  }
  await hostCall(tree.calls.rename(names.fromDir, names.fromName, names.toDir, names.toName))
}

/** Rename by the rows of the design's rename table; the host checks the entry kinds. */
export async function renameEntry(tree: HostTree, tx: RenameMutation): Promise<MutationOutcome> {
  const fromParent = writableDirectory(tree, tx.fromParent)
  const toParent = writableDirectory(tree, tx.toParent)
  const fromName = toHostName(tx.fromName)
  const toName = toHostName(tx.toName)
  const source = await tree.lookup(fromParent, fromName)
  if (!source) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist")
  const replaced = await tree.lookup(toParent, toName)
  if (tx.expectSrcIno !== undefined && source.ino !== tx.expectSrcIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Rename source changed concurrently")
  }
  if (tx.expectDstIno !== undefined && (replaced?.ino ?? null) !== tx.expectDstIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Rename destination changed concurrently")
  }
  if (tx.exchange) {
    throw new VfsErrnoError(Errno.EINVAL, "Host mounts cannot exchange two entries atomically")
  }
  if (replaced && tx.noReplace) throw new VfsErrnoError(Errno.EEXIST, "Destination exists")
  // The same name, or another name of the same inode: rename(2) does nothing.
  if (replaced?.ino === source.ino) return { inode: tree.view(source), noMutation: true }
  await tree.held.use([fromParent, toParent], ([fromDir, toDir]) =>
    move(tree, source, { fromDir: fromDir!, fromName, toDir: toDir!, toName }, tx.noReplace),
  )
  if (replaced) await unlinked(tree, replaced, toParent, toName)
  tree.records.unlink(source, fromParent, fromName)
  tree.records.link(source, toParent, toName)
  await applied(tree, source, { metadata: true })
  await touchedDirectory(tree, fromParent)
  if (toParent !== fromParent) await touchedDirectory(tree, toParent)
  return {
    inode: tree.view(source),
    ...(replaced ? { replacedInode: tree.view(replaced) } : {}),
  }
}

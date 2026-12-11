import { NodeKinds } from "../../core/node-kinds.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { AppliedMutation, EntryVersion, InodeId, PreparedMutation } from "../types.js"
import { changedOnHost, hostCall, isErrno } from "./errors.js"
import { DataMode, type DataHandle, type HostStat, type PathHandle } from "./host-calls.js"
import { toHostName, type HostName } from "./names.js"
import {
  hostDirectoryMode,
  hostFileMode,
  sameHostInode,
  type AppliedChange,
  type HostRecord,
} from "./records.js"
import type { HostTree } from "./tree.js"

/** What a mutation reports, before the mount numbers it. */
export type MutationOutcome = Omit<AppliedMutation, "mutationSeq" | "writeWatermark">
type Mutation<Kind extends PreparedMutation["kind"]> = Extract<PreparedMutation, { kind: Kind }>

/** The create's own open needs these bits under any requested mode and host umask. */
const OWNER_READ_WRITE = 0o600
/** Without this bit in the exact mode, no later open of the new file may write it. */
const OWNER_WRITE = 0o200
/** `mkdir` keeps these bits until the exact mode is set, so the new entry can be opened. */
const OWNER_ALL = 0o700
const TEMPORARY_NAME_BYTES = 8
const encoder = new TextEncoder()

/** A mount root on another host mount is shown read-only, so nothing below it changes. */
export function assertWritableRecord(record: HostRecord): void {
  if (record.foreign) throw new VfsErrnoError(Errno.EROFS, "The entry is on another host mount")
}

/** The directory `ino`, checked writable. */
export function writableDirectory(tree: HostTree, ino: InodeId): HostRecord {
  const dir = tree.requireDirectory(ino)
  assertWritableRecord(dir)
  return dir
}

function assertParentRevision(dir: HostRecord, expected: bigint | undefined): void {
  if (expected !== undefined && dir.dirRevision !== expected) {
    throw new VfsErrnoError(Errno.ESTALE, "Parent directory changed concurrently")
  }
}

/** Every version a conditional mutation names still matches the entry looked up now. */
function assertEntryVersion(
  tree: HostTree,
  dir: HostRecord,
  record: HostRecord | undefined,
  name: Uint8Array,
  expected: EntryVersion,
): void {
  const matches =
    record !== undefined &&
    tree.fileIdentity(record) === expected.file &&
    tree.entryVersion(dir, record, name) === expected.entry &&
    record.contentVersion === expected.content &&
    record.metadataVersion === expected.metadata
  if (!matches) throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch")
}

/**
 * `record`'s stat after a host call changed it, or `fallback` when it cannot be read: no handle
 * or known name reaches it any more, or no descriptor is left to reach it. The host call
 * completed, so reading back its result never fails the guest's call.
 */
async function statAfter(
  tree: HostTree,
  record: HostRecord,
  fallback: HostStat,
): Promise<HostStat> {
  try {
    return await tree.statRecord(record)
  } catch (error) {
    if (!(error instanceof VfsErrnoError)) throw error
    return fallback
  }
}

/** Record that the driver changed `record`, even within the host's time granularity. */
export async function applied(
  tree: HostTree,
  record: HostRecord,
  changed: AppliedChange,
): Promise<void> {
  tree.clock.applied(record, await statAfter(tree, record, record.stat), changed)
}

/** Record that the driver changed `dir`'s entries, even within the host's time granularity. */
export function touchedDirectory(tree: HostTree, dir: HostRecord): Promise<void> {
  return applied(tree, dir, { directory: true })
}

/** Record that the driver removed `parent`'s entry `name` for `record`, and `record`'s stat now. */
export async function unlinked(
  tree: HostTree,
  record: HostRecord,
  parent: HostRecord,
  name: Uint8Array,
): Promise<void> {
  tree.records.unlink(record, parent, name)
  // With no handle and no known name left to stat it, the inode has one link fewer.
  const nlink = record.stat.nlink > 0n ? record.stat.nlink - 1n : 0n
  const stat = await statAfter(tree, record, { ...record.stat, nlink })
  tree.clock.applied(record, stat, { metadata: true })
}

function created(tree: HostTree, dir: HostRecord, record: HostRecord, name: Uint8Array) {
  return { inode: tree.view(record), entryVersion: tree.entryVersion(dir, record, name) }
}

async function openNew(
  tree: HostTree,
  dir: PathHandle,
  name: HostName,
  mode: number,
): Promise<DataHandle | undefined> {
  try {
    return await tree.held.open(() =>
      tree.calls.create(dir, name, hostFileMode(mode) | OWNER_READ_WRITE),
    )
  } catch (error) {
    if (isErrno(error, Errno.EEXIST)) return undefined
    throw error
  }
}

/**
 * An append handle on the file `handle` just created, when the exact mode will not let the owner
 * write: an append is its own open, and a file created `O_APPEND` with mode 000 is still
 * appended to through its creating open. The host umask may have kept owner write off the new
 * file, so the creating handle grants it first, before the exact mode takes it away.
 */
async function openCreatedAppend(
  tree: HostTree,
  handle: DataHandle,
  exact: number,
): Promise<DataHandle | undefined> {
  if ((exact & OWNER_WRITE) !== 0) return undefined
  await hostCall(tree.calls.chmod(handle, OWNER_READ_WRITE))
  // Only an append description needs it, so a create never fails for want of it.
  return tree.held.open(() => tree.calls.reopenData(handle, DataMode.APPEND)).catch(() => undefined)
}

/**
 * Create the file, set its exact mode through the creating handle, and keep that handle for the
 * description that follows: the process may be unable to open the file again.
 */
function createFile(
  tree: HostTree,
  parent: HostRecord,
  name: HostName,
  mode: number,
): Promise<HostRecord | undefined> {
  return tree.held.use([parent], async ([dir]) => {
    const handle = await openNew(tree, dir!, name, mode)
    if (!handle) return undefined
    let append: DataHandle | undefined
    try {
      const exact = hostFileMode(mode)
      append = await openCreatedAppend(tree, handle, exact)
      await hostCall(tree.calls.chmod(handle, exact))
      const record = tree.place(parent, name, await tree.identify(parent, handle))
      tree.data.adoptCreated(record, handle, append)
      return record
    } catch (error) {
      await tree.held.close(handle)
      if (append) await tree.held.close(append)
      throw error
    }
  })
}

/** Make the directory, open it by name, and set its exact mode once it is known to be ours. */
async function makeDirectory(
  tree: HostTree,
  parent: HostRecord,
  name: HostName,
  mode: number,
): Promise<HostRecord | undefined> {
  const exact = hostDirectoryMode(mode)
  const record = await tree.held.use([parent], ([dir]) =>
    tree.adoptAfter(parent, dir!, name, async () => {
      try {
        await hostCall(tree.calls.mkdir(dir!, name, exact | OWNER_ALL))
        return true
      } catch (error) {
        if (isErrno(error, Errno.EEXIST)) return false
        throw error
      }
    }),
  )
  if (!record) return undefined
  if (record.kind !== NodeKinds.DIRECTORY || record.foreign) {
    throw new VfsErrnoError(Errno.EIO, "The new directory changed on the host")
  }
  await tree.held.use([record], ([held]) => hostCall(tree.calls.chmod(held!, exact)))
  return record
}

function makeEntry(
  tree: HostTree,
  parent: HostRecord,
  name: HostName,
  tx: Mutation<"create">,
): Promise<HostRecord | undefined> {
  if (tx.nodeKind === NodeKinds.DIRECTORY) return makeDirectory(tree, parent, name, tx.mode)
  if (tx.nodeKind === NodeKinds.FILE) return createFile(tree, parent, name, tx.mode)
  // Node has no `mknod`, and only `bind` makes a socket file.
  throw new VfsErrnoError(Errno.EPERM, "Host mounts cannot create FIFOs or sockets")
}

export async function createEntry(
  tree: HostTree,
  tx: Mutation<"create">,
): Promise<MutationOutcome> {
  const parent = writableDirectory(tree, tx.parent)
  assertParentRevision(parent, tx.expectParentRevision)
  const name = toHostName(tx.name)
  const made = await makeEntry(tree, parent, name, tx)
  if (made) {
    await touchedDirectory(tree, parent)
    return created(tree, parent, made, name)
  }
  if (tx.exclusive) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists")
  const existing = await tree.lookup(parent, name)
  if (!existing) throw changedOnHost()
  return { ...created(tree, parent, existing, name), noMutation: true }
}

export async function symlinkEntry(
  tree: HostTree,
  tx: Mutation<"symlink">,
): Promise<MutationOutcome> {
  const parent = writableDirectory(tree, tx.parent)
  assertParentRevision(parent, tx.expectParentRevision)
  const name = toHostName(tx.name)
  const record = await tree.held.use([parent], ([dir]) =>
    tree.adoptAfter(parent, dir!, name, async () => {
      await hostCall(tree.calls.symlink(dir!, name, tx.target))
      return true
    }),
  )
  if (record?.kind !== NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.EIO, "The new symbolic link changed on the host")
  }
  await touchedDirectory(tree, parent)
  return created(tree, parent, record, name)
}

/**
 * Link by one of the target's names that still names it, as `link(2)` does by path, and report
 * the target. A host process can still swap the name between that check and the link; and on an
 * overlayfs without an index the new name reports an inode number of its own. Once the host
 * linked, nothing is opened, so the guest's call succeeds.
 */
export async function linkEntry(tree: HostTree, tx: Mutation<"link">): Promise<MutationOutcome> {
  const parent = writableDirectory(tree, tx.parent)
  assertParentRevision(parent, tx.expectParentRevision)
  const target = tree.records.require(tx.targetIno)
  if (target.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EPERM, "Directory hardlinks are forbidden")
  }
  const name = toHostName(tx.name)
  await tree.byLink(target, async (fromDir, fromName) => {
    // A name a host process has since given to another file is skipped, never linked.
    if (!sameHostInode(target, await hostCall(tree.calls.lstat(fromDir, fromName)))) {
      return undefined
    }
    return tree.held.use([parent], async ([toDir]) => {
      await hostCall(tree.calls.link(fromDir, fromName, toDir!, name))
      return true
    })
  })
  tree.records.link(target, parent, name)
  await applied(tree, target, { metadata: true })
  await touchedDirectory(tree, parent)
  return created(tree, parent, target, name)
}

interface Removal {
  readonly parent: InodeId
  readonly name: Uint8Array
  readonly expectTargetIno?: InodeId
  missing(): MutationOutcome
  check(dir: HostRecord, record: HostRecord, name: Uint8Array): void
  remove(dir: PathHandle, name: HostName): Promise<void>
}

async function removeEntry(tree: HostTree, removal: Removal): Promise<MutationOutcome> {
  const parent = writableDirectory(tree, removal.parent)
  const name = toHostName(removal.name)
  const record = await tree.lookup(parent, name)
  if (!record) return removal.missing()
  if (removal.expectTargetIno !== undefined && record.ino !== removal.expectTargetIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Target entry replaced concurrently")
  }
  removal.check(parent, record, name)
  await tree.held.use([parent], ([dir]) => removal.remove(dir!, name))
  await unlinked(tree, record, parent, name)
  await touchedDirectory(tree, parent)
  return { inode: tree.view(record), removed: true }
}

export function unlinkEntry(tree: HostTree, tx: Mutation<"unlink">): Promise<MutationOutcome> {
  return removeEntry(tree, {
    parent: tx.parent,
    name: tx.name,
    expectTargetIno: tx.expectTargetIno,
    missing: () => {
      if (tx.expectEntry || tx.expectTargetIno !== undefined) {
        throw new VfsErrnoError(Errno.ESTALE, "Expected entry disappeared")
      }
      return { removed: false, noMutation: true }
    },
    check: (dir, record, name) => {
      if (record.kind === NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.EISDIR, "Cannot unlink a directory")
      }
      if (tx.expectEntry) assertEntryVersion(tree, dir, record, name, tx.expectEntry)
    },
    remove: (dir, name) => hostCall(tree.calls.unlink(dir, name)),
  })
}

export function removeDirectory(tree: HostTree, tx: Mutation<"rmdir">): Promise<MutationOutcome> {
  return removeEntry(tree, {
    parent: tx.parent,
    name: tx.name,
    expectTargetIno: tx.expectTargetIno,
    missing: () => {
      throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist")
    },
    check: (_dir, record) => {
      if (record.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
      }
    },
    // The host refuses a directory that is not empty.
    remove: (dir, name) => hostCall(tree.calls.rmdir(dir, name)),
  })
}

function temporaryName(): HostName {
  const bytes = globalThis.crypto.getRandomValues(Buffer.alloc(TEMPORARY_NAME_BYTES))
  return toHostName(encoder.encode(`.waffle-symlink-${bytes.toString("hex")}`))
}

/**
 * Make `name` a symlink to `target`. Over an existing entry it is made under a fresh name and
 * renamed into place, so a reader sees the old link or the new one, never neither.
 */
async function placeSymlink(
  tree: HostTree,
  parent: HostRecord,
  dir: PathHandle,
  name: HostName,
  target: Uint8Array,
  replacing: boolean,
): Promise<HostRecord | undefined> {
  if (!replacing) {
    return tree.adoptAfter(parent, dir, name, async () => {
      await hostCall(tree.calls.symlink(dir, name, target))
      return true
    })
  }
  return tree.adoptAfter(parent, dir, name, async () => {
    const fresh = temporaryName()
    await hostCall(tree.calls.symlink(dir, fresh, target))
    try {
      await hostCall(tree.calls.rename(dir, fresh, dir, name))
    } catch (error) {
      await tree.calls.unlink(dir, fresh).catch(() => undefined)
      throw error
    }
    return true
  })
}

export async function replaceSymlink(
  tree: HostTree,
  tx: Mutation<"replaceSymlink">,
): Promise<MutationOutcome> {
  const parent = writableDirectory(tree, tx.parent)
  const name = toHostName(tx.name)
  const existing = await tree.lookup(parent, name)
  if (tx.expectTargetIno !== undefined && (existing?.ino ?? null) !== tx.expectTargetIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Target entry changed concurrently")
  }
  if (tx.exclusive && existing) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists")
  if (tx.expectEntry) assertEntryVersion(tree, parent, existing, name, tx.expectEntry)
  if (existing?.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink")
  }
  const record = await tree.held.use([parent], ([dir]) =>
    placeSymlink(tree, parent, dir!, name, tx.target, existing !== undefined),
  )
  if (record?.kind !== NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.EIO, "The new symbolic link changed on the host")
  }
  if (existing) await unlinked(tree, existing, parent, name)
  await touchedDirectory(tree, parent)
  return {
    ...created(tree, parent, record, name),
    ...(existing ? { replacedInode: tree.view(existing) } : {}),
  }
}

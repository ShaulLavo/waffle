import { NodeKinds } from "../../core/node-kinds.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { HeldDirectories } from "./held-dirs.js"
import { DataMode, type DataHandle } from "./host-calls.js"
import type { HostRecord, SharedDataHandle } from "./records.js"

/**
 * Created files whose handle waits for the description that follows the create. A create opens
 * the file for reading and writing and keeps that handle, because the process may be unable to
 * open the file again: a file created with mode 000 is still written through its creating open.
 */
const MAX_PENDING_CREATES = 16

/** A created file whose create still holds its handles, and whether one is an append handle. */
interface PendingCreate {
  readonly record: HostRecord
  readonly append: boolean
}

/** A handle a create opened, counted once for the create itself. */
function createdHandle(handle: DataHandle): SharedDataHandle {
  return { opened: Promise.resolve(handle), handle, refs: 1 }
}

/** The error a data open of a `kind` that is not a regular file fails with. */
function notOpenable(kind: HostRecord["kind"]): VfsErrnoError {
  if (kind === NodeKinds.DIRECTORY) return new VfsErrnoError(Errno.EISDIR, "Is a directory")
  if (kind === NodeKinds.SYMLINK) return new VfsErrnoError(Errno.ELOOP, "Is a symbolic link")
  // FIFOs, sockets and devices on the host are listed and never opened.
  return new VfsErrnoError(Errno.ENXIO, "Host special files cannot be opened")
}

/** A mode `record` has a handle open for. */
function openMode(record: HostRecord): DataMode | undefined {
  for (const mode of record.data.keys()) return mode
  return undefined
}

export interface DataOpeners {
  /** Open `record` by one of its names, checked to be the inode looked up. */
  byName(record: HostRecord, mode: DataMode): Promise<DataHandle>
  /** Open `record` again through a handle it already has, checked the same way. */
  reopen(record: HostRecord, through: DataHandle, mode: DataMode): Promise<DataHandle>
}

/**
 * Up to one host handle per file and mode, opened with exactly the access a guest asked for and
 * shared by every description, revision and call that needs it. A handle closes when its last
 * user releases it. A file the driver created keeps its read-write handle as both its read and
 * write handle until the first description takes it, or until newer creates push it out.
 */
export class DataHandles {
  private readonly pendingCreates: PendingCreate[] = []

  constructor(
    private readonly held: HeldDirectories,
    private readonly openers: DataOpeners,
    private readonly onIdle: () => void,
  ) {}

  /** The handle for `mode`, opened if the file has none, counted until `release`. */
  async acquire(record: HostRecord, mode: DataMode): Promise<DataHandle> {
    if (record.kind !== NodeKinds.FILE) throw notOpenable(record.kind)
    let shared = record.data.get(mode)
    if (!shared) {
      const opened = this.open(record, mode)
      const created: SharedDataHandle = { opened, handle: undefined, refs: 0 }
      shared = created
      record.data.set(mode, created)
      opened.then(
        (handle) => {
          created.handle = handle
        },
        () => {
          if (record.data.get(mode) === created) record.data.delete(mode)
        },
      )
    }
    shared.refs++
    try {
      return await shared.opened
    } catch (error) {
      shared.refs--
      throw error
    }
  }

  /** Run `fn` on the handle for `mode`, held until it settles. */
  async use<T>(
    record: HostRecord,
    mode: DataMode,
    fn: (handle: DataHandle) => Promise<T>,
  ): Promise<T> {
    const handle = await this.acquire(record, mode)
    try {
      return await fn(handle)
    } finally {
      this.release(record, mode)
    }
  }

  release(record: HostRecord, mode: DataMode): void {
    const shared = record.data.get(mode)
    if (!shared) return
    shared.refs--
    if (shared.refs > 0) return
    for (const [key, value] of record.data) {
      if (value === shared) record.data.delete(key)
    }
    // A settled handle starts closing now, so a descriptor count that follows waits for it.
    if (shared.handle) {
      void this.held.close(shared.handle)
    } else {
      void shared.opened.then(
        (handle) => this.held.close(handle),
        () => undefined,
      )
    }
    this.onIdle()
  }

  /**
   * Keep a created file's read-write handle, and the append handle opened before its exact mode
   * was set if it has one, for the description that follows its create.
   */
  adoptCreated(record: HostRecord, handle: DataHandle, append: DataHandle | undefined): void {
    const shared = createdHandle(handle)
    record.data.set(DataMode.READ, shared)
    record.data.set(DataMode.WRITE, shared)
    if (append) record.data.set(DataMode.APPEND, createdHandle(append))
    this.pendingCreates.push({ record, append: append !== undefined })
    if (this.pendingCreates.length > MAX_PENDING_CREATES) {
      this.releaseCreated(this.pendingCreates.shift()!)
    }
  }

  /** A description of `record` opened: the create's own reference is no longer needed. */
  settleCreated(record: HostRecord): void {
    const index = this.pendingCreates.findIndex((created) => created.record === record)
    if (index < 0) return
    this.releaseCreated(this.pendingCreates.splice(index, 1)[0]!)
  }

  /**
   * Run `fn` on a handle the file already has open, holding it meanwhile, or run `otherwise` when
   * it has none. A file with no name left is reached only this way.
   */
  async withOpen<T>(
    record: HostRecord,
    fn: (handle: DataHandle) => Promise<T>,
    otherwise: () => Promise<T>,
  ): Promise<T> {
    const mode = openMode(record)
    if (mode === undefined) return otherwise()
    return this.use(record, mode, fn)
  }

  /** Close every handle; the driver is released. */
  async closeAll(records: Iterable<HostRecord>): Promise<void> {
    const closing: Promise<void>[] = []
    for (const record of records) {
      const handles = new Set(record.data.values())
      record.data.clear()
      for (const shared of handles) {
        closing.push(
          shared.opened.then(
            (handle) => this.held.close(handle),
            () => undefined,
          ),
        )
      }
    }
    this.pendingCreates.length = 0
    await Promise.all(closing)
  }

  private releaseCreated(created: PendingCreate): void {
    this.release(created.record, DataMode.WRITE)
    if (created.append) this.release(created.record, DataMode.APPEND)
  }

  /** A new mode reopens through a handle the file already has: exact, and unlinked files work. */
  private open(record: HostRecord, mode: DataMode): Promise<DataHandle> {
    return this.withOpen(
      record,
      (through) => this.openers.reopen(record, through, mode),
      () => this.openers.byName(record, mode),
    )
  }
}

import { selectForClone } from "./fd-selection.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK, FDFLAG_SYNC } from "../../core/fd-flags.js"
import { FIRST_PREOPEN_FD, type SlotTargetBinding } from "../../core/fd-numbering.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { ENDPOINT_RESOURCE } from "../../core/slot-kind.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SlotGrant } from "./grant.js"
import {
  MAX_OPEN_FDS_PER_PROCESS,
  OfdResourceKind,
  type ProcessFdEntry,
  type ProcessFdTable,
} from "./ofd.js"
import type { FsContext } from "./process-table.js"

/** Descriptions to validate at admission. Exact exec also names the page-owned streams. */
export interface ExecSelection {
  readonly fds: readonly number[]
  readonly expectedIncarnations?: readonly number[]
  readonly targets?: readonly number[]
  /** Present for exact exec, even with no streams. Explicit exec instead uses the listed targets. */
  readonly streams?: readonly SlotTargetBinding[]
}

type SlotResource = "file" | "directory" | "socket" | typeof ENDPOINT_RESOURCE

export interface ExecSlot {
  readonly fd: number
  readonly grant: SlotGrant
  /** A page-held stream's reference, or the kind of the slot the kernel cloned. */
  readonly resource: SlotResource | number
  /** Index of a still-current description, for optional directory cursor metadata. */
  readonly described?: number
  readonly fdflags?: number
}

export interface ExecSnapshot {
  readonly slots: readonly ExecSlot[]
  readonly stagedCwd: string | null
}

/** Identify page transfers by description, so dup2 can move a stream while admission waits. */
export class ExecReservation {
  private readonly streams = new Map<bigint, number>()
  private readonly described = new Map<bigint, number>()
  private readonly selected: readonly ProcessFdEntry[]
  private readonly exact: boolean
  private consumed = false
  readonly targets: readonly number[]

  constructor(
    readonly source: FsContext,
    selection: ExecSelection,
  ) {
    const { entries, targets } = selectForClone(source.fds, selection.fds, selection)
    this.selected = entries
    this.targets = targets
    this.exact = selection.streams !== undefined
    this.checkCapacity(MAX_OPEN_FDS_PER_PROCESS)
    if (!selection.streams) return
    for (const [index, entry] of entries.entries()) this.described.set(entry.ofd.id, index)
    for (const { fd, reference } of selection.streams) {
      const entry = source.fds.require(fd)
      this.streams.set(entry.ofd.id, reference)
    }
  }

  /** Attach must admit every possible exact slot, including one a sibling opens later. */
  checkCapacity(capacity: number): void {
    const sourceLimit = Math.min(
      this.source.fds.slotTable?.capacity ?? MAX_OPEN_FDS_PER_PROCESS,
      MAX_OPEN_FDS_PER_PROCESS,
    )
    const fits = this.exact ? capacity >= sourceLimit : this.targets.every((fd) => fd < capacity)
    if (!fits) throw new VfsErrnoError(Errno.EMFILE, "Exec slot table is too small")
  }

  /** Only the pipe reservations are needed now. No descriptor or cwd is frozen here. */
  reserve(child: FsContext): Promise<void> {
    const entries = this.exact
      ? this.exactEntries().filter((entry) => typeof this.resource(entry) !== "number")
      : this.selected
    return this.source.fds.inheritHolds(child.fds, child.taskPid, undefined, entries)
  }

  /** Snapshot in one kernel turn. Only a newly opened pipe can need another ring reservation. */
  populate(child: ProcessFdTable): ExecSlot[] | undefined {
    if (this.consumed) throw new VfsErrnoError(Errno.ESRCH, "Exec reservation already consumed")
    this.consumed = true
    if (this.exact) return this.populateExact(child)
    for (const [index, entry] of this.selected.entries()) {
      if (this.source.fds.get(entry.fd) !== entry)
        throw new VfsErrnoError(Errno.EBADF, "Explicit exec source was replaced")
      cloneSlot(child, entry, this.targets[index]!)
    }
  }

  /** Keep the explicit source slots by identity until the predecessor releases its locks. */
  explicitEntries(): ReadonlySet<ProcessFdEntry> {
    return new Set(this.selected)
  }

  private exactEntries(): ProcessFdEntry[] {
    return this.source.fds.listEntries().filter((entry) => !entry.cloexec)
  }

  private resource(entry: ProcessFdEntry): SlotResource | number {
    const resource = entry.ofd.resource
    if (resource.kind === OfdResourceKind.VFS)
      return resource.file.directory ? NodeKinds.DIRECTORY : NodeKinds.FILE
    if (resource.kind === OfdResourceKind.SOCKET_END) return NodeKinds.SOCKET
    const reference = this.streams.get(entry.ofd.id)
    if (reference !== undefined) return reference
    if (this.source.fds.relaysBySlot(entry.ofd)) return ENDPOINT_RESOURCE
    throw new VfsErrnoError(Errno.ENOTSUP, "Exec cannot inherit this endpoint")
  }

  private populateExact(child: ProcessFdTable): ExecSlot[] {
    const entries = this.exactEntries()
    const place = preopenPlacement(entries)
    const slots: ExecSlot[] = []
    for (const entry of entries) {
      const fd = entry.grant.preopen === undefined ? entry.fd : place(entry.fd)
      const resource = this.resource(entry)
      if (typeof resource !== "number") cloneSlot(child, entry, fd)
      slots.push({
        fd,
        grant: entry.grant,
        resource,
        described: this.described.get(entry.ofd.id),
        fdflags: fileFlags(entry),
      })
    }
    slots.sort((a, b) => a.fd - b.fd)
    return slots
  }
}

/** Compact surviving preopens in descriptor order without moving ordinary descriptors. */
function preopenPlacement(entries: readonly ProcessFdEntry[]) {
  const occupied = new Set(entries.map((entry) => entry.fd))
  let free = FIRST_PREOPEN_FD
  return (fd: number) => {
    while (free < fd && occupied.has(free)) free++
    if (free >= fd) return fd
    occupied.delete(fd)
    return free++
  }
}

function cloneSlot(child: ProcessFdTable, entry: ProcessFdEntry, fd: number): void {
  child.installAt(fd, entry.ofd, { retain: true, rights: entry.rights, grant: entry.grant })
}

/** The guest may never have described this file, or changed its flags since then. */
function fileFlags(entry: ProcessFdEntry): number | undefined {
  const resource = entry.ofd.resource
  if (resource.kind !== OfdResourceKind.VFS || resource.file.directory) return
  let flags = entry.ofd.nonBlock ? FDFLAG_NONBLOCK : 0
  if (resource.file.append) flags |= FDFLAG_APPEND
  if (resource.file.syncOnWrite) flags |= FDFLAG_SYNC
  return flags
}

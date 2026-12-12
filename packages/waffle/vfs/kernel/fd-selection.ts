import { Errno, VfsErrnoError } from "../errno.js"
import type { ProcessFdEntry, ProcessFdTable } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import { MAX_OPEN_FDS_PER_PROCESS } from "./slot-table.js"

/** Validate a requested placement without taking references or allocating slots. */
export function selectForClone(
  source: ProcessFdTable,
  fds: readonly number[],
  options: {
    readonly expectedIncarnations?: readonly number[]
    readonly targets?: readonly number[]
  },
  limit = MAX_OPEN_FDS_PER_PROCESS,
): { entries: ProcessFdEntry[]; targets: readonly number[] } {
  if (fds.length > limit) {
    throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached")
  }
  const expectedIncarnations = options.expectedIncarnations
  const entries = fds.map((fd, index) => {
    const entry = source.require(fd)
    const expectedInc = expectedIncarnations?.[index]
    if (expectedInc !== undefined && expectedInc !== 0 && entry.slotIncarnation !== expectedInc) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`)
    }
    if (!exportsBySlot(source, entry)) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
    }
    return entry
  })
  const targets = options.targets ?? Array.from(fds, (_fd, index) => index)
  requireDistinctTargets(targets, fds.length)
  return { entries, targets }
}

/** Refuse spawn targets that are not one distinct non-negative fd per cloned entry. */
function requireDistinctTargets(targets: readonly number[], count: number): void {
  if (targets.length !== count) {
    throw new VfsErrnoError(Errno.EINVAL, "Spawn targets do not match the cloned descriptors")
  }
  const seen = new Set<number>()
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]!
    if (!Number.isInteger(target) || target < 0 || seen.has(target)) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid spawn target descriptor ${target}`)
    }
    seen.add(target)
  }
}

/**
 * Whether a spawn or exec may clone `entry` by its slot: a VFS, socket, ring-held, or FIFO
 * description. Any other endpoint reaches a child only through the lane that bound it.
 */
export function exportsBySlot(source: ProcessFdTable, entry: ProcessFdEntry): boolean {
  const kind = entry.ofd.resource.kind
  if (kind === OfdResourceKind.VFS || kind === OfdResourceKind.SOCKET_END) return true
  return source.relaysBySlot(entry.ofd)
}
